# Run the service under its own account

The service runs as `giggabit-mail`, a system account without a password, a home
directory, or a login shell. It owns the stored data and the runtime directory.
Agents run as the user who installed the service and reach it only through the
enrollment socket and the tailnet listener.

The enrollment socket accepts one local user. An access rule on the runtime
directory lets that user pass through without listing or changing it, and the
socket itself is open. A group would have been simpler, but a new membership takes
effect only after the user signs in again, and a user's main group can have other
members.

An upgrade creates the account and hands the stored data over while the service is
stopped. Going back to a version without the account hands the data back, also
after an interruption. The unit file of each saved version says who owns the data.
The account stays when a version without it returns, because removing and creating
it again could give its files to another account with the same number.
