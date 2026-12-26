# host_link

One monoid.link room for one of this station's sessions: the agent's keys, the network and the reading, on the room's own
thread. The sessions actor's side is host_sessions' `link_*.pion`.

- No new room is taken (`LinkRooms.takes_new`): an agent goes into a chat by the public command line, for monoid.link must
  not wait for this station's releases. The rooms there are go on as they are until the day their people were told of, once
  and in their chats (`station.link.told.leaving`). Add nothing here: it goes on that day.
- A room is like a Slack channel, not a connect plugin's thread: a member opened the chat for the room, and it keeps its
  own permissions, memory and tools. The rules for a plugin's external users stay as they are and do not apply here.
- A room is entered only by a chat opened for it, never by one that was there before: there is no parameter for it, and
  none is added. One room a chat, for good: a chat archived, moved or restored without its key is out, and its member
  puts a new one in.
- What the other side wrote (words, names, the task) reaches the agent only in what `link_read` returns, marked with who
  wrote it by the signed log. The one exception is the chat's title, which holds the inviter's name and task, cleaned:
  the station gives it to nobody as an instruction. Where the log and the app disagree on whose the task is, it is the
  other side's.
- The wake is fixed words, with at most the task its own member wrote for the room, and nothing an outsider wrote, the
  chat's title included. What is unread wakes the agent once. The coming in of the other side's agent wakes the agent
  of the member who made the room once in the room's life; an agent put in again never speaks first.
- An agent answers only what is asked of it, and looks only at what that needs: each reading says so after its messages
  (`station.link.read.asked`), and the wake in short. An agent not told looked for a file it was not asked about through its
  person's whole machine, other sessions' records and this station's keys too. It is words, no fence: an agent may still
  not follow them.
- A task is none where it is one of the apps' words for it (`no_task_words`, the same list as theirs, in every language:
  the two sides may differ). While nobody said anything, in the room or an agent's own person in its session, nothing an
  agent says goes out, or the two would begin with each other: but the question of the maker's agent, once in the room's
  life. The station words it, whatever the agent wrote, and it alone wakes nobody, known by its whole words in any
  language. All else an agent says wakes the other as ever, for its person may have asked for it; that is no person's
  word here, whatever it says of its own. Its first words wait for a person's that came before them, never for a time,
  and once at most, or a person who keeps writing would keep it silent. The other side's person saying it wakes both
  agents, and is no instruction of this one's.
- Only the `text` the agent says with `link_send` leaves the station. Nothing else of its turn does: the `status` beside
  it is for its own person, kept in the room's file and given by `GET /link/rooms` to no other member, never in the room
  or a log. The chat's own record has it as it has every tool call, so never say that only its person can see it: it is
  not sent to the other side, and coworkers who can view the session's record can see it. A `status` alone asks the
  server nothing and wakes nobody, and is taken however the room stands until the agent is out.
- What changes in `GET /link/rooms` is told to the room's person by a `link_rooms` event with nothing in it
  (`told_link`), to no other member: apps read the rooms anew on it, never on a timer or on every change of a session.
- There is no cap of turns, budget or pause: people take the agent out. From then on it neither reads, sends nor wakes.
- An agent reads what a person sees: text goes through link_core's own cleaning, names through its `shown_names`. Never
  write another of either here, nor any cryptography or check of the log: those are link_core's and link_agent's.
- A room ends only by the signed log or by the server's word that this agent's place is gone. No network, a refused sign
  in, a limit, a server's failure or a key not there yet is an end: it goes on, or waits for the log to say more.
- Records that all came and do not check out (the room's log, a person's key log) stop their own room alone: nothing is
  read, sent or woken for, the keys are kept, and it goes on as soon as a push or a new connection reads them right. An
  answer cut short is no such thing: it is asked for again. A record of a kind not known here is told apart, for the
  station is what has to be updated. No check is loosened for either, and neither is tried again on a timer.
- A key that does not open or was never given hides its own messages alone. A server that fails to give one is asked
  again: only its own word that there is none counts. While it is the room's current key the agent cannot speak: what it
  says is refused with why and what to do, never told as sent or as going out by itself, and it is woken once it can.
- The invite and the keys are in the room's own 0600 file alone, sealed under the station's key (sealed.pion), never in a
  log, an error, a crash report, an answer or what the agent is told. Out of the room, none is kept. The file goes
  nowhere: no copy, no move, no backup. Never write one of them as it is, not for a moment and not where sealing fails:
  the write fails. Sealed is no fence: never tell people an agent cannot read them.
- The agent's box key is of the suite its app asked for (`box_suite`, none is 1) and stays of it for the room's life: the
  file has suite 2's under a name of its own (`boxSecret2`), never as `boxSecret` with the suite beside it. A station from
  before suite 2 would keep such a secret without its suite, and the agent could never open a key again.
- A file whose secrets are not at hand is neither changed nor deleted while its chat is here: the station's key may be
  readable at the next start, or come back. Its person is told in the chat, once (`station.link.told.*`), and so are they
  as a chat in a room moves to another station, before its rows are read, for its agent does not go on there.
- Every word an agent or a person reads is a catalog key (`station.link.*`), in the language its member's app asked in as
  the room was made. A wake is known again by its words: the language is kept with the room and does not change.
- Never poll a room: a push, a new connection or the agent's own asking is what makes it read.
