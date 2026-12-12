import { Bell } from "lucide-react";
import styles from "../components/PreferencesSettings.module.css";
import { useSettings } from "../contexts";

export default function PreferencesSettings() {
  const { settings, updateSettings } = useSettings();
  const onUpdate = updateSettings;

  return (
    <div>
      <div className={styles.header}>
        <Bell size={20} />
        <h2>Preferences</h2>
      </div>

      <div className={styles.form}>
        <div className={styles.field}>
          <label htmlFor="notificationBehavior">Notification Behavior</label>
          <select
            id="notificationBehavior"
            className={styles.select}
            value={settings.notificationBehavior}
            onChange={(e) => onUpdate({ notificationBehavior: e.target.value as "always" | "unfocused" | "never" })}
          >
            <option value="always">Always notify</option>
            <option value="unfocused">Only when app is unfocused</option>
            <option value="never">Never</option>
          </select>
        </div>

        <div className={styles.field}>
          <label htmlFor="maxToolRounds">Max tool call rounds</label>
          <input
            id="maxToolRounds"
            type="number"
            className={styles.input}
            min={1}
            max={10000}
            value={settings.maxToolRounds}
            onChange={(e) => {
              const parsed = parseInt(e.target.value, 10);
              if (Number.isNaN(parsed)) return;
              onUpdate({ maxToolRounds: Math.min(10000, Math.max(1, parsed)) });
            }}
          />
          <span className={styles.hint}>
            Maximum number of tool call rounds per message before the agent stops (default 200).
          </span>
        </div>

        <div className={styles.field}>
          <label className={styles.checkboxLabel}>
            <input
              type="checkbox"
              checked={settings.disableSuggestedFollowUps}
              onChange={(e) => onUpdate({ disableSuggestedFollowUps: e.target.checked })}
            />
            Disable suggested follow-ups
          </label>
        </div>
      </div>
    </div>
  );
}
