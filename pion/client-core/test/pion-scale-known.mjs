// What pion-scale-gate.test.mjs finds over now (scripts/scale-gate.ts), each kept at the most its measure came to with a
// knob three times: `KNOWN_RUN` a defect found and not mended yet, `GROWS_RUN` a growth the product means, `FULLSCAN` a
// whole table read while a person waits; `WHY` what each statement they name is and who mends it. All only fall.
// PION_SCALE_PRINT=1 prints them as they would be.

/// `<way> | <knob> | <fingerprint> | <kind>`: the most of its measure with the knob three times.
export const KNOWN_RUN = {
  "fleet | stations | * | totalSteps": 4029,
  "fleet | stations | ecdcf16cd4c9ccef | calls": 15,
  "fleet | stations | 9b5c994343b63ef7 | calls": 12,
  "fleet | stations | 7a00ead359814dd8 | calls": 15,
  "tags | stations | * | totalSteps": 380,
  "tags | stations | a8d3780a0d8bd51c | calls": 15,
  "call:chats.window | chats | d921be81c949ec39 | steps": 744,
  "call:chats.window | chats | d921be81c949ec39 | stepsMax": 744,
  "call:chat.pin | stations | 63eb7c2467372c7a | new": 52,
};

/// The daily run checks each violation against its own 10x upper limit. Keys use the same format as KNOWN_RUN.
/// Remove entries that no longer fail. Each fingerprint needs an explanation and a mender in WHY.
export const KNOWN_TEN = {
  "fleet | stations | * | totalSteps": 8689,
  "fleet | stations | ecdcf16cd4c9ccef | calls": 50,
  "fleet | stations | 9b5c994343b63ef7 | calls": 40,
  "fleet | stations | 7a00ead359814dd8 | calls": 50,
  "otherPresets | stations | 183936e5fd467a1b | new": 13,
  "tags | stations | * | totalSteps": 1269,
  "tags | stations | a8d3780a0d8bd51c | calls": 50,
  "call:chats.window | stations | * | totalSteps": 2012,
  "call:chats.window | stations | d921be81c949ec39 | steps": 873,
  "call:chats.window | stations | d921be81c949ec39 | stepsMax": 873,
  "call:chat.pin | chats | 63eb7c2467372c7a | new": 52,
  "call:chat.pin | stations | 63eb7c2467372c7a | new": 52,
};

export const GROWS_RUN = {};

export const FULLSCAN = {};

/// What each statement the tables name is (its fingerprint; `*` a whole way's), and who mends it.
export const WHY = {
  "*":
    "Total VM steps across the whole constant-output journey grow with the number of authorized stations (fleet, tags, and call:chats.window). Mender: the database performance line.",
  "183936e5fd467a1b":
    "The station row cache checks one hit every 64 calls (cc_topics_workspace.pion, station_rows_of). With fifty stations otherPresets spans calls 292 through 373. Call 320 checks row (320/64)%50 = 5 and reads station_fit once. With five stations calls 40 through 49 include no check. Mender: the Pion core line.",
  "ecdcf16cd4c9ccef":
    "Fleet checks the active time range once per authorized station on first read. Mender: the database performance line.",
  "9b5c994343b63ef7":
    "Fleet reads one running count per online station by primary key. Mender: the database performance line.",
  "7a00ead359814dd8":
    "Run once a station or a row more as the data grows (chat). Mender: the database performance line, ordering it by what core.held shows in use.",
  "a8d3780a0d8bd51c":
    "Read the kept tag counts once per authorized station. Calls grow with the number of stations in the workspace. Mender: the database performance line.",
  "d921be81c949ec39":
    "chats.window widens the list to 60 rows and fetches row cache entries joined with chat. At 3x chats more rows miss the warm chat_row cache and fall back to chat.json. Mender: the database performance line.",
  "63eb7c2467372c7a":
    "listed_payload_sql(active_only=true, shared=true, per_row_bypass=true) variant (kept_chat_rows.pion, instr(r.key,?2)=1) triggered during chat.pin refresh at 3x stations and 10x chats/stations; after removing the eager Arc refresh, the 10x out-of-window target's first read already carries the overlay and takes this 52-step per_row_bypass keyed lookup while total call:chat.pin steps drop sharply (vs prior 17,537: 15,157 / -13.6% at k1/people/profiles/messages, 14,520 / -17.2% at 3x stations). Mender: the database performance line.",
};
