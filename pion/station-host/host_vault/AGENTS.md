# host_vault

- A plain library belongs to an account, never to an email: an email may be given to another person later, who would
  read the first one's secrets. `owner` (an item's, its requests', grants' and default's) is only the name it stands
  under. Take that name once, at the entrance, from `plain_library_of` for a member and `plain_library_asked` for a
  chat (Node `PlainAccounts.libraryOf`, `asked`), and compare `owner` with it alone, never with a credential's email.
- That name may go to another account at any moment. Every step that writes looks again in its own transaction, by one
  check alone (`library_write`, Node `PlainAccounts.write` and `check`), and every read goes through `library_read`
  (Node `read`). Never add a check of your own beside them.
- What more than one account may have saved is given to nobody: kept, and said with what to do. Never guess one.
  A record that cannot be read is never read as nobody: refuse for now. One that was damaged counts as others unknown.
- A library another station moves here comes with whose it is, or that nobody is known. One that says neither is from a
  station too old to say it: refuse it before anything is written, so its source keeps it.
- The last release on Node keeps the same tables, and a station from before goes by the
  name alone, so a name an account no longer comes with must be let go of before another account is given it.
- A request of the encrypted vault to keep a secret, to list or to use another workspace's is its account's
  (`ownerSub`, `request_accounts.pion`), for the same reason: `owner` is the email to show, and the lock's roster keeps
  the one of the day a person joined. Decide, list, seal, tell and take back by the account alone; seal to no device by
  an email. One that says no account (a station from before) is its email's only where all that is known (devices,
  chats, emails seen, roster) names one account ever: `RequestOwners` alone says so, writes nothing, and never asks whose
  the plain library is, which says who has the email now. It is told to nobody.
