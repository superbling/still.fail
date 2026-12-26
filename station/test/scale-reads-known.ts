// What scale-reads.test.ts finds over now (scripts/scale-gate.ts), each kept at the most its measure came to at three
// times the station: `KNOWN_RUN` a defect found and not mended yet (`<read> | station | * | pages`: the pages it touched
// cold), `GROWS_RUN` a growth the product means, `FULLSCAN` a whole table read while a device waits; `WHY` what each
// statement they name is and who mends it; `ANSWER_GROWS` the reads whose answer grows with the station, and why. All
// only fall. SCALE_READS_PRINT=1 prints them as they would be.

/// `<read> | station | <fingerprint> | <kind>`: the most of its measure at three times the station.
export const KNOWN_RUN: Record<string, number> = {
  // (371 before threads took agent_numbers: a byte more a row, one more page)
  "chatMarks | station | * | pages": 372,
  "chatMarks | station | * | totalSteps": 8635,
  "chatMarks | station | 6791bd09107822ac | steps": 3473,
  "chatMarks | station | 6791bd09107822ac | stepsMax": 3473,
  "chatMarks | station | 274c7af9a1db57ce | steps": 3312,
  "chatMarks | station | 274c7af9a1db57ce | stepsMax": 3312,
  "chatMarks | station | 51e85ddbdbc6b9e4 | steps": 1361,
  "chatMarks | station | 51e85ddbdbc6b9e4 | stepsMax": 1361,
  "chatMarks | station | ac5882b4df849454 | steps": 758,
  "chatMarks | station | ac5882b4df849454 | stepsMax": 758,
  // (701 before threads took agent_numbers: one more page)
  "searchChatList | station | * | pages": 702,
  "searchChatList | station | * | totalSteps": 100540,
  "searchChatList | station | 5d0b4cd69c7aad66 | steps": 82514,
  "searchChatList | station | 5d0b4cd69c7aad66 | stepsMax": 82514,
  "searchChatList | station | 0b50e3cfe3d60dc6 | steps": 9006,
  "searchChatList | station | 0b50e3cfe3d60dc6 | stepsMax": 9006,
  "searchChatList | station | 3b4b61bd4ea98ad7 | steps": 9006,
  "searchChatList | station | 3b4b61bd4ea98ad7 | stepsMax": 9006,
  "usageWorkload | station | a1d1f7f5b81d9041 | steps": 2810,
  "usageWorkload | station | * | totalSteps": 3466,
  "usageWorkload | station | a1d1f7f5b81d9041 | stepsMax": 2810,
  "usageWorkload | station | 81ca0a5ad7ac3b4f | steps": 460,
  "usageWorkload | station | 81ca0a5ad7ac3b4f | stepsMax": 460,
};

/// The daily run checks each violation against its own 10x upper limit. Keys use the same format as KNOWN_RUN.
/// Remove entries that no longer fail. Each fingerprint needs an explanation and a mender in WHY.
export const KNOWN_TEN: Record<string, number> = {
  // (1191 before threads took project_rev: a byte more a row, five more pages; reads made narrower since gave two back;
  // one more page as it took agent_numbers)
  "chatMarks | station | * | pages": 1195,
  "chatMarks | station | * | totalSteps": 28235,
  "chatMarks | station | 6791bd09107822ac | steps": 11523,
  "chatMarks | station | 6791bd09107822ac | stepsMax": 11523,
  "chatMarks | station | 274c7af9a1db57ce | steps": 11012,
  "chatMarks | station | 274c7af9a1db57ce | stepsMax": 11012,
  "archiveLook | station | 5a4596b2c11cecbd | fullscan": 499,
  "archiveLook | station | 948d8e0e2e76ca23 | fullscan": 2,
  "changed chats | station | 3151ed7eb1245907 | fullscan": 499,
  "changed sharedChats | station | 3151ed7eb1245907 | fullscan": 499,
  "changed threads | station | ee24190eb2fc6c06 | fullscan": 4999,
  "chatMarks | station | 51e85ddbdbc6b9e4 | steps": 4511,
  "chatMarks | station | 51e85ddbdbc6b9e4 | stepsMax": 4511,
  "chatMarks | station | ac5882b4df849454 | fullscan": 499,
  "chatMarks | station | ac5882b4df849454 | steps": 2508,
  "chatMarks | station | ac5882b4df849454 | stepsMax": 2508,
  "chats archived | station | 040e5703f35418a2 | fullscan": 4999,
  "chats archived | station | 1f089d97efdaa32b | fullscan": 4999,
  "chats archived | station | 7d84ac30a11bab4c | fullscan": 4999,
  "chats archived | station | ade3d86c9f7aedc3 | fullscan": 4999,
  "chats archived | station | dbab52dbdc3b393a | fullscan": 4999,
  "chats archived | station | f90ee8e090bb0438 | fullscan": 4999,
  "chats archived | station | fe4b6c3c4472e53d | fullscan": 4999,
  "chats | station | 3151ed7eb1245907 | fullscan": 499,
  "internalCardMessagePage | station | a5616f5e4815ea8e | fullscan": 18,
  "recentChatList | station | 2fda11798f46633f | fullscan": 9,
  // (2339 before threads took project_rev: four more pages, two given back since; one more as it took agent_numbers)
  "searchChatList | station | * | pages": 2342,
  "searchChatList | station | * | totalSteps": 335040,
  "searchChatList | station | 5d0b4cd69c7aad66 | fullscan": 4999,
  "searchChatList | station | 0b50e3cfe3d60dc6 | fullscan": 4999,
  "searchChatList | station | 3b4b61bd4ea98ad7 | fullscan": 4999,
  "searchChatList | station | 5d0b4cd69c7aad66 | steps": 275014,
  "searchChatList | station | 5d0b4cd69c7aad66 | stepsMax": 275014,
  "searchChatList | station | 0b50e3cfe3d60dc6 | steps": 30006,
  "searchChatList | station | 0b50e3cfe3d60dc6 | stepsMax": 30006,
  "searchChatList | station | 3b4b61bd4ea98ad7 | steps": 30006,
  "searchChatList | station | 3b4b61bd4ea98ad7 | stepsMax": 30006,
  "threadList | station | 7d84ac30a11bab4c | fullscan": 4999,
  "threads | station | ee24190eb2fc6c06 | fullscan": 4999,
  "threads active page | station | * | pages": 949,
  // (19176, and 19579 below, before it read agent_numbers: a step more a thread answered)
  "threads active page | station | 4b43140d94af5716 | stepsPerG": 19377,
  "threads active page mid | station | * | pages": 949,
  "threads active page mid | station | a7e94a7d31c8d447 | stepsPerG": 19780,
  "usageWorkload | station | a1d1f7f5b81d9041 | steps": 9362,
  "usageWorkload | station | * | totalSteps": 11071,
  "usageWorkload | station | a1d1f7f5b81d9041 | stepsMax": 9362,
  "usageWorkload | station | 81ca0a5ad7ac3b4f | steps": 1513,
  "usageWorkload | station | 81ca0a5ad7ac3b4f | stepsMax": 1513,
};

export const GROWS_RUN: Record<string, number> = {};

export const FULLSCAN: Record<string, number> = {
  "archiveLook | station | 5a4596b2c11cecbd | fullscan": 149,
  "archiveLook | station | 948d8e0e2e76ca23 | fullscan": 2,
  "changed chats | station | 3151ed7eb1245907 | fullscan": 149,
  "changed sharedChats | station | 3151ed7eb1245907 | fullscan": 149,
  "changed threads | station | ee24190eb2fc6c06 | fullscan": 1499,
  "chatMarks | station | ac5882b4df849454 | fullscan": 149,
  "chats archived | station | 040e5703f35418a2 | fullscan": 1499,
  "chats archived | station | 1f089d97efdaa32b | fullscan": 1499,
  "chats archived | station | 7d84ac30a11bab4c | fullscan": 1499,
  "chats archived | station | ade3d86c9f7aedc3 | fullscan": 1499,
  "chats archived | station | dbab52dbdc3b393a | fullscan": 1499,
  "chats archived | station | f90ee8e090bb0438 | fullscan": 1499,
  "chats archived | station | fe4b6c3c4472e53d | fullscan": 1499,
  "chats | station | 3151ed7eb1245907 | fullscan": 149,
  "internalCardMessagePage | station | a5616f5e4815ea8e | fullscan": 18,
  "recentChatList | station | 2fda11798f46633f | fullscan": 9,
  "searchChatList | station | 5d0b4cd69c7aad66 | fullscan": 1499,
  "searchChatList | station | 0b50e3cfe3d60dc6 | fullscan": 1499,
  "searchChatList | station | 3b4b61bd4ea98ad7 | fullscan": 1499,
  "threadList | station | 7d84ac30a11bab4c | fullscan": 1499,
  "threads | station | ee24190eb2fc6c06 | fullscan": 1499,
};

/// What each statement the tables name is (its fingerprint; `*` a whole read's), and who mends it.
export const WHY: Record<string, string> = {
  "*":
    "The read's statements or steps for each item it answers grow with the station. Mender: the database performance line.",
  "51e85ddbdbc6b9e4":
    "The threads the listed sessions take part in, at once by their keys (readops_chats THREADS_OF_SESSIONS_SQL, driven from json_each): its steps follow the sessions listed. Mender: the database performance line, paging chatMarks with its list.",
  "a1d1f7f5b81d9041":
    "usageWorkload's ended turns of its window from turn_workload_ended alone (usageworkload.pion TURN_WORKLOAD_ENDED_SQL, its primary key's range, no sessions joined): the workload a window shows is every turn ended in it, so its steps follow the turns of the window. Mender: the database performance line, keeping each quarter's sums once it is over.",
  "81ca0a5ad7ac3b4f":
    "usageWorkload's workspace of each session with turns or jobs ended in its window, once a session at once by their keys from the sessions_ws covering index (usageworkload.pion SESSIONS_WS_OF_SQL, driven from json_each): its steps follow the sessions at work in the window. Mender: the database performance line, keeping each quarter's sums once it is over.",
  "040e5703f35418a2":
    "Reads thread_state, merged whole (a full scan). In chats archived it is the archive read whole for cores from before its pages (`GET /chats?archived=1` without `page`, the old contract): the archive is most of the station, so a scan is its cheapest plan; current cores read it a page at a time. Mender: the station line, taking the read out with its old cores once OLDEST_CORE passes them.",
  "2fda11798f46633f":
    "Reads recent_chat_rows whole (a full scan). Mender: the database performance line, ordering it by what core.held shows in use.",
  "3151ed7eb1245907":
    "Reads sessions whole (a full scan); its steps a run grow with the station (sessions). Mender: the database performance line, ordering it by what core.held shows in use.",
  "5a4596b2c11cecbd":
    "Reads sessions whole (a full scan). Mender: the database performance line, ordering it by what core.held shows in use.",
  "ee24190eb2fc6c06":
    "Reads threads, reads whole (a full scan). Mender: the database performance line, ordering it by what core.held shows in use.",
  "4b43140d94af5716":
    "A page of the live chats' threads: it goes over every live chat before it takes its 200, about 17 steps a live chat and 55 a thread it answers (50 live chats, 50 answered: 3575 steps; 500 live, 200 answered: 19377), so its steps follow the live chats, never the archive. Mender: the database performance line, seeking a page's threads by id.",
  "a7e94a7d31c8d447":
    "The same page below an id: it too goes over every live chat before it takes its 200 (50 live chats, 50 answered: 3676 steps; 500 live, 200 answered: 19780). Mender: the database performance line, seeking a page's threads by id.",
  "7d84ac30a11bab4c":
    "Reads threads, reads whole (a full scan): threadList by design (a device keeps the list whole). In chats archived it is the archive read whole for cores from before its pages (`GET /chats?archived=1` without `page`, the old contract): the archive is most of the station, so a scan is its cheapest plan; current cores read it a page at a time. Mender: the station line, taking the read out with its old cores once OLDEST_CORE passes them.",
  "948d8e0e2e76ca23":
    "Reads archive_mark_meta whole (a full scan). Mender: the database performance line, ordering it by what core.held shows in use.",
  "6791bd09107822ac":
    "The latest turn of each listed session of the chats with no card, read at once by their keys only where it needs a person (readops_chats LAST_NEED_TURNS_SQL): its steps follow the chats listed, as chatMarks answers of each. Mender: the database performance line, paging chatMarks with its list.",
  "ac5882b4df849454":
    "The sessions not archived, by sessions_live, only their key and workspace (chatmarks.pion LIVE_SESSION_KEYS_SQL): every listed session's, as chatMarks answers of the whole list; its steps a run grow with the station (sessions). Mender: the database performance line, paging chatMarks with its list.",
  "274c7af9a1db57ce":
    "The listed chats' threads and who is in each, at once by their ids (chatmarks.pion MARKS_THREADS_SQL, driven from json_each): its steps follow the chats listed. Mender: the database performance line, paging chatMarks with its list.",
  "a5616f5e4815ea8e":
    "Reads entries, page whole (a full scan). Mender: the database performance line, ordering it by what core.held shows in use.",
  "ade3d86c9f7aedc3":
    "Scans thread_state once and looks up each row in merged by thread and said_n. In chats archived it is the archive read whole for cores from before its pages (`GET /chats?archived=1` without `page`, the old contract): the archive is most of the station, so a scan is its cheapest plan; current cores read it a page at a time. Mender: the station line, taking the read out with its old cores once OLDEST_CORE passes them.",
  "5d0b4cd69c7aad66":
    "searchChatList's scan of every workspace: each chat once, its narrow keys and its title words, latest and first words read from their messages (no `merged`, no home session; the few edits laid over after), in no order and with no members, the matched ordered in memory. A search matches the words of every chat, so it reads threads and their messages whole (a full scan); its steps a run grow with the station. Mender: the database performance line, with an index of the words searched.",
  "0b50e3cfe3d60dc6":
    "searchChatList's session titles, read whole once to match a search of every chat (sessions): two scans joined in memory cost less than a lookup of each member. Mender: the database performance line, with an index of the words searched.",
  "3b4b61bd4ea98ad7":
    "searchChatList's members of every chat, read whole once to match a search of every chat (thread_sessions), never a correlated subquery a chat. Mender: the database performance line, with an index of the words searched.",
  "1f089d97efdaa32b":
    "Reads sessions whole (a full scan) for each one's activity (readops_core SESSION_ACTIVITY_SQL), deliveries and letter_deliveries sought only where one waits. In chats archived it is the archive read whole for cores from before its pages (`GET /chats?archived=1` without `page`, the old contract): the archive is most of the station, so a scan is its cheapest plan; current cores read it a page at a time. Mender: the station line, taking the read out with its old cores once OLDEST_CORE passes them.",
  "dbab52dbdc3b393a":
    "Reads thread_sessions whole (a full scan). In chats archived it is the archive read whole for cores from before its pages (`GET /chats?archived=1` without `page`, the old contract): the archive is most of the station, so a scan is its cheapest plan; current cores read it a page at a time. Mender: the station line, taking the read out with its old cores once OLDEST_CORE passes them.",
  "f90ee8e090bb0438":
    "Reads thread_people whole (a full scan). In chats archived it is the archive read whole for cores from before its pages (`GET /chats?archived=1` without `page`, the old contract): the archive is most of the station, so a scan is its cheapest plan; current cores read it a page at a time. Mender: the station line, taking the read out with its old cores once OLDEST_CORE passes them.",
  "fe4b6c3c4472e53d":
    "Reads sessions whole (a full scan). In chats archived it is the archive read whole for cores from before its pages (`GET /chats?archived=1` without `page`, the old contract): the archive is most of the station, so a scan is its cheapest plan; current cores read it a page at a time. Mender: the station line, taking the read out with its old cores once OLDEST_CORE passes them.",
};

export const ANSWER_GROWS: Record<string, string> = {
  "archiveLook":
    "The archive review's batch read of the chats to look at, every one past its idle time by design. 30 \u2192 130 items.",
  "changed chats":
    "A device's list read whole by design: the device keeps the list whole and reads it again by what changed (changed/*). 50 \u2192 150 items.",
  "changed sessions":
    "A device's list read whole by design: the device keeps the list whole and reads it again by what changed (changed/*). 50 \u2192 150 items.",
  "changed sharedChats":
    "A device's list read whole by design: the device keeps the list whole and reads it again by what changed (changed/*). 50 \u2192 150 items.",
  "changed threads":
    "A device's list read whole by design: the device keeps the list whole and reads it again by what changed (changed/*). 500 \u2192 1500 items.",
  "changed threads active":
    "A device's list of live chats' threads read whole by design: the device keeps it whole and reads it again by what changed (changed/*); it follows the live chats, never the archive. 50 \u2192 150 items.",
  "chats":
    "A device's interactive read answering every item of the station whole: a defect (to be paged). 50 \u2192 150 items.",
  "chats archived":
    "The archive whole, for cores from before its pages (GET /chats?archived=1 without page; current cores read it a page at a time, chats archived page): kept for them until OLDEST_CORE passes them. 450 \u2192 1350 items.",
  "outflowChats":
    "A batch read for Comma and the workspace's other stations, its window of a month whole by design, a page of 1000 at most. 500 \u2192 1000 items.",
  "sessions":
    "A device's list read whole by design: the device keeps the list whole and reads it again by what changed (changed/*). 50 \u2192 150 items.",
  "threadList":
    "A device's list read whole by design: the device keeps the list whole and reads it again by what changed (changed/*). 500 \u2192 1500 items.",
  "threads":
    "A device's list read whole by design: the device keeps the list whole and reads it again by what changed (changed/*). 500 \u2192 1500 items.",
  "threads active":
    "A device's list of live chats' threads read whole, for cores from before its pages (GET /threads?archived=0 without page; current cores read it a page at a time, threads active page): the device keeps it whole and reads it again by what changed (changed/*); it follows the live chats, never the archive. 50 \u2192 150 items.",
  "threads active page":
    "A page of the live chats' threads: at most 200 threads and 512 KiB, the next below its last id; at three times, the scale station's live chats fit in one page, so it follows them up to 200; at ten times it stops there (200 of 500), while each page still goes over every live chat (KNOWN_TEN). 50 \u2192 150 items.",
  "threads active page mid":
    "A page of the live chats' threads below an id: at most 200 threads and 512 KiB; at three times, the scale station's live chats below it fit in one page, so it follows them up to 200; at ten times it stops there (200 of 500), while each page still goes over every live chat (KNOWN_TEN). 50 \u2192 150 items.",
};
