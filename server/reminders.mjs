// Deadline reminder timer.
//
// Sends one "fill in your wish" message 24 hours and 2 hours before the
// deadline to members who still have no wish. Marks live in SQLite
// (table "reminders"), so a restart never repeats a reminder, and the whole
// loop is skipped for games that were already drawn.
export function startReminderTimer({ domain, notify, intervalMs = 60000, logger = console }) {
  const tick = () => {
    try {
      const sent = domain.runReminders(notify);
      if (sent > 0) logger.log(`Reminders sent: ${sent}`);
    } catch (err) {
      // A broken deadline value must never take the timer down.
      logger.error('Reminder tick failed:', err.message);
    }
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  // Run once shortly after startup so a restart during the window still warns.
  const first = setTimeout(tick, 5000);
  first.unref?.();
  return timer;
}
