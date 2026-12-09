import {
  endHourOptions,
  formatHourOption,
  localDateHourToDate,
  nextEndAfter,
  startHourOptions,
  type CustomUsageRange,
} from "./token-usage";

interface Props {
  value: CustomUsageRange;
  onChange: (next: CustomUsageRange) => void;
  validationError: string | null;
}

export default function UsageTimeRangeBar({ value, onChange, validationError }: Props) {
  function toggleUntilNow(untilNow: boolean) {
    if (untilNow) {
      onChange({ ...value, untilNow: true });
      return;
    }
    const start = localDateHourToDate(value.startDate, value.startHour);
    const end = localDateHourToDate(value.endDate, value.endHour);
    if (end && (!start || end.getTime() > start.getTime())) {
      onChange({ ...value, untilNow: false });
      return;
    }
    onChange({ ...value, ...nextEndAfter(start), untilNow: false });
  }

  return (
    <div className="token-usage-range">
      <div className="token-usage-range-controls">
        <div className="token-usage-range-group">
          <span className="token-usage-range-label">开始</span>
          <input
            type="date"
            value={value.startDate}
            onChange={(event) => onChange({ ...value, startDate: event.target.value })}
            aria-label="开始日期"
          />
          <select
            value={value.startHour}
            onChange={(event) => onChange({ ...value, startHour: Number(event.target.value) })}
            aria-label="开始小时"
          >
            {startHourOptions.map((hour) => (
              <option key={hour} value={hour}>{formatHourOption(hour)}</option>
            ))}
          </select>
        </div>
        <div className="token-usage-range-group">
          <span className="token-usage-range-label">结束</span>
          <input
            type="date"
            value={value.endDate}
            disabled={value.untilNow}
            onChange={(event) => onChange({ ...value, endDate: event.target.value })}
            aria-label="结束日期"
          />
          <select
            value={value.endHour}
            disabled={value.untilNow}
            onChange={(event) => onChange({ ...value, endHour: Number(event.target.value) })}
            aria-label="结束小时"
          >
            {endHourOptions.map((hour) => (
              <option key={hour} value={hour}>{formatHourOption(hour)}</option>
            ))}
          </select>
        </div>
        <label className="token-usage-until-now">
          <input
            type="checkbox"
            checked={value.untilNow}
            onChange={(event) => toggleUntilNow(event.target.checked)}
          />
          <span>至今</span>
        </label>
      </div>
      {validationError && <p className="token-usage-range-error" role="alert">{validationError}</p>}
    </div>
  );
}
