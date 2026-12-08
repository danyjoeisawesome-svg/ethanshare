/** On/off switch (a styled checkbox, so keyboard and screen readers work as usual). */
export function Switch({ checked, onChange, label, ariaLabel }) {
  return (
    <label className="switch">
      <input type="checkbox" checked={!!checked} onChange={(e) => onChange(e.target.checked)} aria-label={label ? undefined : ariaLabel} />
      <span className="switch-track" aria-hidden="true">
        <span className="switch-thumb" />
      </span>
      {label && <span className="switch-label">{label}</span>}
    </label>
  );
}
