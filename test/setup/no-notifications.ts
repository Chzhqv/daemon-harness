/** The daemons that tests start inherit no session bus, so none shows a notification on the desktop of whoever runs them. */
export default function noNotifications(): void {
  delete process.env["DBUS_SESSION_BUS_ADDRESS"];
}
