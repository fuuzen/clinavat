import { randomUUID } from 'node:crypto';
import type { Store } from '../database.js';
import type { User } from '../models.js';
import { ensureLocalHost } from '../local-host.js';

/** Reconciles interrupted runs, ephemeral host connections, orphan images, and expired tokens after Hub startup. */
export function runStartupRecovery(store: Store): void {
  // Images of a send that failed or of a discarded queued message. The day of grace keeps those of a send
  // retried across a restart.
  store.run(`DELETE FROM message_images WHERE created_at < datetime('now','-1 day')
    AND id NOT IN (SELECT image.value FROM messages, json_each(messages.images) AS image WHERE messages.images IS NOT NULL)
    AND id NOT IN (SELECT image.value FROM session_input_queue, json_tree(session_input_queue.inputs) AS image
      WHERE image.path LIKE '$[%].images')`);

  const interruptedAt = new Date().toISOString();
  store.run(`UPDATE session_turns SET status='interrupted',completed_at=?,paused_at=NULL,
    duration_ms=CASE WHEN status='paused' AND duration_ms IS NOT NULL THEN duration_ms
      ELSE MAX(0,CAST((julianday(?)-julianday(started_at))*86400000 AS INTEGER)-paused_ms) END
    WHERE status IN ('running','pausing','paused')`, interruptedAt, interruptedAt);
  store.run("UPDATE sessions SET status='interrupted' WHERE status IN ('running','waiting','pausing','paused')");
  // Their reports wait for the user in the master's agent panel; a restart never replays them by itself.
  // A review loop's task says so, and its reviewer's rounds, which only the loop reads, are settled with it.
  store.run(`UPDATE agent_tasks SET report='[review loop] 服务重新启动，审查闭环被中断；分支上的修改尚未通过审查，可用 message_agent 带 review 重新发起'
    WHERE status='running' AND child_session_id IN (SELECT coder_session_id FROM review_loops WHERE status='running')`);
  store.run(`UPDATE agent_tasks SET delivered_at=? WHERE delivered_at IS NULL AND notify=0
    AND child_session_id IN (SELECT verifier_session_id FROM review_loops WHERE status='running')`, interruptedAt);
  store.run(`UPDATE agent_tasks SET status='interrupted',finished_at=?,report=COALESCE(report,'服务重新启动，子智能体的执行被中断')
    WHERE status='running'`, interruptedAt);
  store.run(`UPDATE discussions SET status='stopped',finished_at=?,detail='服务重新启动，讨论被中断' WHERE status='running'`, interruptedAt);
  store.run(`UPDATE review_loops SET status='stopped',phase='finished',finished_at=?,detail='服务重新启动，审查闭环被中断' WHERE status='running'`, interruptedAt);
  store.run(`UPDATE boost_runs SET status='stopped',finished_at=?,updated_at=?,detail='服务重新启动，深度攻关已中断；点击「断点重试」可从当前阶段继续' WHERE status='running'`, interruptedAt, interruptedAt);
  store.run(`UPDATE swarms SET status='stopped',finished_at=?,updated_at=? WHERE status='running'`, interruptedAt, interruptedAt);
  store.run(`UPDATE swarm_members SET state='stopped',updated_at=? WHERE state='working'`, interruptedAt);
  // Teamwork runs survive Hub restarts: in-flight phases pause cleanly so the user can resume from the exact milestone.
  store.run(
    `UPDATE teamwork_runs SET status='paused',updated_at=?,detail='服务重新启动，团队任务已安全暂停；点击「断点继续」可从当前阶段恢复'
     WHERE status IN ('planning','executing','auditing') OR (status='interviewing' AND interview_questions IS NULL)`,
    interruptedAt,
  );
  store.run(
    `UPDATE teamwork_milestones
     SET status='pending',audit_round=CASE WHEN audit_round > 0 THEN audit_round - 1 ELSE 0 END,updated_at=?
     WHERE status IN ('executing','auditing')`,
    interruptedAt,
  );
  const stoppedMonitors = store.all<{ master_session_id: string; name: string }>(
    "SELECT master_session_id,name FROM agent_monitors WHERE status='running'",
  );
  store.run(`UPDATE agent_monitors SET status='stopped',finished_at=?,next_check_at=NULL,detail='服务重新启动，定时巡检已停止' WHERE status='running'`, interruptedAt);
  const byMaster = new Map<string, string[]>();
  for (const row of stoppedMonitors) {
    const names = byMaster.get(row.master_session_id);
    if (names) names.push(row.name); else byMaster.set(row.master_session_id, [row.name]);
  }
  for (const [masterId, names] of byMaster) {
    store.run(
      "INSERT INTO messages(id,session_id,role,content) VALUES(?,?,'system',?)",
      randomUUID(), masterId, `服务重新启动，以下后台定时巡检已停止：${names.join('、')}。如需继续巡检请重新启动。`,
    );
  }
  store.run(`UPDATE session_btw_exchanges SET status='error',error=COALESCE(error,'服务重启，旁路提问已中断'),completed_at=?
    WHERE status='running'`, interruptedAt);
  store.run("UPDATE dev_hosts SET status='DISCONNECTED' WHERE status='CONNECTED' AND kind IN ('ssh','client')");
  for (const user of store.all<User>("SELECT * FROM users WHERE role='admin'")) ensureLocalHost(store, user.id);
  store.run("UPDATE approvals SET status='expired', reason='服务重新启动' WHERE status='pending'");
  store.run('DELETE FROM auth_sessions WHERE expires_at < ?', Date.now());
}
