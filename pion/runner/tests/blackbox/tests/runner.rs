#![cfg(unix)]

//! Runs the runner around small /bin/sh agents and talks to it as a station would. What these tests decide is the
//! code's, not the machine's speed's: they wait for what the processes do (a line, an exit), with no limit of time.

use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use serde_json::{Value, json};

fn bin() -> String {
    std::env::var("STILLFAIL_RUNNER_TEST_BIN")
        .expect("STILLFAIL_RUNNER_TEST_BIN must be set to the stillfail-runner binary")
}

/// A short path: socket paths are limited to about 100 bytes.
fn tmpdir(name: &str) -> PathBuf {
    let dir = PathBuf::from(format!("/tmp/sfr-{}-{name}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    dir
}

fn alive(pid: i64) -> bool {
    unsafe { libc::kill(pid as i32, 0) == 0 }
}

/// Waits for `pid`, not this test's child, to end (kqueue on macOS, pidfd on Linux); one gone already is not found.
#[cfg(target_os = "macos")]
fn ends(pid: i64) {
    // SAFETY: a kqueue of this function's, a change and an event in live structs, the kqueue closed after.
    unsafe {
        let kq = libc::kqueue();
        assert!(kq >= 0, "kqueue: {}", std::io::Error::last_os_error());
        let mut change: libc::kevent = std::mem::zeroed();
        change.ident = pid as usize;
        change.filter = libc::EVFILT_PROC;
        change.flags = libc::EV_ADD | libc::EV_ONESHOT;
        change.fflags = libc::NOTE_EXIT;
        let mut got: libc::kevent = std::mem::zeroed();
        let n = loop {
            let n = libc::kevent(kq, &change, 1, &mut got, 1, std::ptr::null());
            if n >= 0 || std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted {
                break n;
            }
        };
        libc::close(kq);
        assert_eq!(n, 1, "kevent: {}", std::io::Error::last_os_error());
        let (flags, fflags, data) = (got.flags, got.fflags, got.data);
        let gone = flags & libc::EV_ERROR != 0 && data == libc::ESRCH as isize;
        assert!(gone || fflags & libc::NOTE_EXIT != 0, "{pid}: flags {flags:#x}, data {data}");
    }
}

#[cfg(target_os = "linux")]
fn ends(pid: i64) {
    // SAFETY: pidfd_open on `pid` gives a descriptor readable once `pid` exits (or ESRCH if gone already), closed after.
    unsafe {
        let pidfd = libc::syscall(libc::SYS_pidfd_open, pid as libc::pid_t, 0 as libc::c_uint);
        if pidfd < 0 {
            let err = std::io::Error::last_os_error();
            assert_eq!(err.raw_os_error(), Some(libc::ESRCH), "pidfd_open({pid}): {err}");
            return;
        }
        let fd = pidfd as libc::c_int;
        let mut pfd = libc::pollfd { fd, events: libc::POLLIN, revents: 0 };
        let n = loop {
            let n = libc::poll(&mut pfd, 1, -1);
            if n >= 0 || std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted {
                break n;
            }
        };
        libc::close(fd);
        assert_eq!(n, 1, "poll pidfd({pid}): {}", std::io::Error::last_os_error());
    }
}

/// An answer to an attach without which run of the runner gave it, which is another each time.
fn place(mut attached: Value) -> Value {
    assert!(attached.as_object_mut().unwrap().remove("run").is_some(), "{attached}");
    attached
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as u64
}

struct Runner {
    dir: PathBuf,
    info: Value,
    /// The runner when this test started it directly (it is then a zombie once it exits, until waited for).
    child: Option<Child>,
}

impl Runner {
    fn start(name: &str, script: &str) -> Runner {
        Runner::start_with(name, &[], script)
    }

    fn start_with(name: &str, extra: &[&str], script: &str) -> Runner {
        Runner::start_in(tmpdir(name), extra, script)
    }

    fn start_in(dir: PathBuf, extra: &[&str], script: &str) -> Runner {
        let mut child = Command::new(bin())
            .args(["--dir", dir.to_str().unwrap(), "--id", "a"])
            .args(extra)
            .args(["--", "/bin/sh", "-c", script])
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let info = ready_line(child.stdout.take().unwrap());
        Runner { dir, info, child: Some(child) }
    }

    fn pid(&self, key: &str) -> i64 {
        self.info[key].as_i64().unwrap()
    }

    fn connect(&self) -> Client {
        let stream = UnixStream::connect(self.info["socket"].as_str().unwrap()).unwrap();
        Client { reader: BufReader::new(stream.try_clone().unwrap()), writer: stream, said: None }
    }

    fn files(&self) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(&self.dir).map(|d| d.map(|e| e.unwrap().file_name().into_string().unwrap()).collect()).unwrap_or_default();
        names.sort();
        names
    }

    /// Does `what` while the runner stands still: it finds all of it at once as it goes on.
    fn held<T>(&self, what: impl FnOnce() -> T) -> T {
        let pid = self.child.as_ref().unwrap().id() as i32;
        // SAFETY: signals and waits for this test's own child, which WUNTRACED does not reap as it stops.
        unsafe {
            assert_eq!(libc::kill(pid, libc::SIGSTOP), 0);
            let mut status = 0;
            assert_eq!(libc::waitpid(pid, &mut status, libc::WUNTRACED), pid);
            assert!(libc::WIFSTOPPED(status), "{status:#x}");
        }
        let done = what();
        assert_eq!(unsafe { libc::kill(pid, libc::SIGCONT) }, 0);
        done
    }

    /// Waits for a runner this test started to exit, with its code.
    fn exited(&mut self) -> i32 {
        self.child.as_mut().unwrap().wait().unwrap().code().unwrap_or(-1)
    }
}

impl Drop for Runner {
    fn drop(&mut self) {
        unsafe {
            libc::kill(-(self.pid("pgid") as i32), libc::SIGKILL);
            libc::kill(self.pid("runner") as i32, libc::SIGKILL);
        }
        if let Some(child) = self.child.as_mut() {
            let _ = child.wait();
        }
        let _ = fs::remove_dir_all(&self.dir);
    }
}

/// The ready line, and that stdout closes after it.
fn ready_line(stdout: impl std::io::Read) -> Value {
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    let info: Value = serde_json::from_str(&line).unwrap_or_else(|e| panic!("ready line {line:?}: {e}"));
    assert_eq!(info["ready"], json!(true));
    let mut rest = String::new();
    reader.read_line(&mut rest).unwrap();
    assert_eq!(rest, "", "stdout closes after the ready line");
    info
}

struct Client {
    reader: BufReader<UnixStream>,
    writer: UnixStream,
    /// What the runner said as it was attached to (where it begins): kept aside, the rest read on past it.
    said: Option<Value>,
}

impl Client {
    fn send(&mut self, message: Value) {
        self.writer.write_all(format!("{message}\n").as_bytes()).unwrap();
    }

    /// The next message, or None once the runner closed the connection.
    fn recv(&mut self) -> Option<Value> {
        loop {
            let mut line = String::new();
            let message: Value = match self.reader.read_line(&mut line) {
                Ok(0) => return None,
                Ok(_) => serde_json::from_str(&line).unwrap(),
                // A connection the runner shut down can also end in a reset.
                Err(e) if e.kind() == std::io::ErrorKind::ConnectionReset => return None,
                Err(e) => panic!("reading from the runner: {e}"),
            };
            if message["op"] != "attached" {
                return Some(message);
            }
            self.said = Some(message);
        }
    }

    /// Closes its side and reads to the end: the runner reads a connection's messages in order up to its end, so once
    /// the end is back, everything sent before (an ack, say) has been taken.
    fn leave(mut self) {
        self.writer.shutdown(std::net::Shutdown::Write).unwrap();
        while self.recv().is_some() {}
    }

    fn write(&mut self, data: &[u8]) {
        self.send(json!({"op": "write", "data": B64.encode(data)}));
    }

    /// Reads `out` messages, checking their offsets run on from `at`, until `stream` has `want` bytes in all.
    fn read_until(&mut self, at: &mut [u64; 2], got: &mut [Vec<u8>; 2], stream: usize, want: usize) {
        while got[stream].len() < want {
            let message = self.recv().expect("connection ended");
            assert_eq!(message["op"], "out", "{message}");
            self.take(message, at, got);
        }
    }

    fn take(&mut self, message: Value, at: &mut [u64; 2], got: &mut [Vec<u8>; 2]) {
        let i = match message["stream"].as_str() {
            Some("out") => 0,
            Some("err") => 1,
            other => panic!("stream {other:?}"),
        };
        assert_eq!(message["at"].as_u64().unwrap(), at[i], "offsets run on: {message}");
        let data = B64.decode(message["data"].as_str().unwrap()).unwrap();
        at[i] += data.len() as u64;
        got[i].extend(data);
    }

    /// Everything up to the exit, which must come last.
    fn until_exit(&mut self, mut at: [u64; 2]) -> ([Vec<u8>; 2], Value) {
        let mut got = [vec![], vec![]];
        loop {
            let message = self.recv().expect("connection ended before the exit");
            if message["op"] == "exit" {
                return (got, message);
            }
            assert_eq!(message["op"], "out", "{message}");
            self.take(message, &mut at, &mut got);
        }
    }

    /// Sends what the runner refuses and reads up to the refusal: the runner is there and has handled everything sent
    /// before (a connection's messages are handled in order), and sent nothing meanwhile.
    fn handled(&mut self) {
        self.send(json!({"op": "nothing"}));
        let said = self.recv().expect("connection ended");
        assert_eq!(said["error"], "unknown op \"nothing\"", "{said}");
    }
}

#[test]
fn the_ready_line_says_where_everything_is() {
    let before = now_ms();
    let runner = Runner::start("ready", "read x");
    let after = now_ms();
    let info = &runner.info;
    let dir = runner.dir.to_str().unwrap();
    assert_eq!(info["id"], "a");
    assert_eq!(info["program"], "/bin/sh");
    assert_eq!(info["args"], json!(["-c", "read x"]));
    assert_eq!(info["socket"], format!("{dir}/a.sock"));
    assert_eq!(info["out"], format!("{dir}/a.out"));
    assert_eq!(info["err"], format!("{dir}/a.err"));
    assert_eq!(info["runner"].as_u64().unwrap(), runner.child.as_ref().unwrap().id() as u64);
    assert_eq!(info["pid"], info["pgid"], "the agent leads its own group");
    assert_ne!(info["pid"], info["runner"]);
    assert_eq!(unsafe { libc::getpgid(runner.pid("pid") as i32) } as i64, runner.pid("pid"));
    let started = info["startedAt"].as_u64().unwrap();
    assert!(before <= started && started <= after, "{before} <= {started} <= {after}");
    // The json on disk is the ready line without "ready".
    let mut on_disk: Value = serde_json::from_str(&fs::read_to_string(runner.dir.join("a.json")).unwrap()).unwrap();
    on_disk["ready"] = json!(true);
    assert_eq!(&on_disk, info);
    for name in ["a.json", "a.sock"] {
        assert_eq!(fs::metadata(runner.dir.join(name)).unwrap().permissions().mode() & 0o777, 0o600, "{name}");
    }
    assert_eq!(runner.files(), ["a.err", "a.json", "a.out", "a.sock"]);
    // The runner left its starter's session.
    assert_eq!(unsafe { libc::getsid(runner.pid("runner") as i32) } as i64, runner.pid("runner"));
}

#[test]
fn output_comes_with_its_offsets_then_the_exit_and_again_on_the_next_attach() {
    let runner = Runner::start("offsets", "printf abc; printf def >&2; sleep 0.1; printf ghi; printf jk >&2; exit 3");
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    let ([out, err], exit) = client.until_exit([0, 0]);
    assert_eq!(out, b"abcghi");
    assert_eq!(err, b"defjk");
    assert_eq!(exit, json!({"op": "exit", "code": 3, "signal": null}));
    // The files hold the same bytes.
    assert_eq!(fs::read(runner.dir.join("a.out")).unwrap(), b"abcghi");
    assert_eq!(fs::read(runner.dir.join("a.err")).unwrap(), b"defjk");
    // Nothing acknowledged: a new connection is sent it all again, exit included.
    let mut again = runner.connect();
    again.send(json!({"op": "attach"}));
    let ([out, err], exit) = again.until_exit([0, 0]);
    assert_eq!((out.as_slice(), err.as_slice()), (&b"abcghi"[..], &b"defjk"[..]));
    assert_eq!(exit["code"], 3);
}

#[test]
fn the_exit_comes_after_all_output_even_what_a_child_writes_late() {
    // The child writes once the agent has exited (the agent's end of a fifo closed), holding the output open till then.
    // The output may take as long as it takes to end: what comes first is the code's, not the machine's speed's.
    let dir = tmpdir("all");
    let script = "head -c 300000 /dev/zero | tr '\\0' x; mkfifo late; (read x <late; printf late) & exec 3>late; exit 0";
    let runner = Runner::start_with("all", &["--settle-ms", "86400000", "--cwd", dir.to_str().unwrap()], script);
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    let ([out, _], exit) = client.until_exit([0, 0]);
    assert_eq!(out.len(), 300_004);
    assert!(out.ends_with(b"xlate"));
    assert_eq!(exit["code"], 0);
}

#[test]
fn the_exit_comes_once_the_output_had_its_time_though_a_child_holds_it_open() {
    let runner = Runner::start_with("held", &["--settle-ms", "0"], "sleep 600 & exit 0");
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    let (_, exit) = client.until_exit([0, 0]);
    assert_eq!(exit["code"], 0);
}

#[test]
fn a_second_connection_attaching_resumes_from_the_ack() {
    let runner = Runner::start("ack", "printf 'one\\n'; read x; printf 'two\\n'");
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    let (mut at, mut got) = ([0, 0], [vec![], vec![]]);
    client.read_until(&mut at, &mut got, 0, 4);
    assert_eq!(got[0], b"one\n");
    client.send(json!({"op": "ack", "out": 9, "err": 0}));
    assert_eq!(client.recv().unwrap()["op"], "error", "an ack past the end is refused");
    client.send(json!({"op": "ack", "out": 2, "err": 0}));
    client.leave();

    let mut second = runner.connect();
    second.send(json!({"op": "attach"}));
    let (mut at, mut got) = ([2, 0], [vec![], vec![]]);
    second.read_until(&mut at, &mut got, 0, 2);
    assert_eq!(got[0], b"e\n");
    second.send(json!({"op": "ack", "out": 4}));
    second.leave();

    let mut third = runner.connect();
    third.send(json!({"op": "attach"}));
    // All acknowledged: nothing to send.
    third.handled();
    third.write(b"go\n");
    let ([out, _], exit) = third.until_exit([4, 0]);
    assert_eq!(out, b"two\n");
    assert_eq!(exit["code"], 0);
}

#[test]
fn what_was_acknowledged_gives_its_disk_back_its_offsets_staying() {
    use std::os::unix::fs::MetadataExt;
    // 40 MiB written, then a line once stdin says so.
    let runner = Runner::start("punch", "head -c 41943040 /dev/zero; read x; printf 'after\\n'");
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    let (mut at, mut got) = ([0, 0], [vec![], vec![]]);
    client.read_until(&mut at, &mut got, 0, 41943040);
    let out = runner.info["out"].as_str().unwrap().to_string();
    let before = fs::metadata(&out).unwrap();
    client.send(json!({"op": "ack", "out": 41943040, "err": 0}));
    client.handled();
    let after = fs::metadata(&out).unwrap();
    assert_eq!(after.len(), before.len(), "the file keeps its length: offsets stay as they were");
    assert!(after.blocks() * 512 < before.blocks() * 512 / 2, "the disk under what was acknowledged is given back: {} then {}", before.blocks(), after.blocks());
    client.write(b"go\n");
    let ([more, _], exit) = client.until_exit([41943040, 0]);
    assert_eq!(more, b"after\n", "what follows comes on from there");
    assert_eq!(exit["code"], 0);
}

#[test]
fn what_the_station_keeps_is_not_given_back() {
    use std::os::unix::fs::MetadataExt;
    // 40 MiB written and acknowledged, the station keeping from its start (a turn still running began there).
    let runner = Runner::start("keep", "head -c 41943040 /dev/zero; read x; printf 'after\\n'");
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    let (mut at, mut got) = ([0, 0], [vec![], vec![]]);
    client.read_until(&mut at, &mut got, 0, 41943040);
    let out = runner.info["out"].as_str().unwrap().to_string();
    let before = fs::metadata(&out).unwrap();
    client.send(json!({"op": "ack", "out": 41943040, "err": 0, "keep": 0}));
    client.handled();
    assert_eq!(fs::metadata(&out).unwrap().blocks(), before.blocks(), "kept whole");
    // That turn ended: what came before goes.
    client.send(json!({"op": "ack", "out": 41943040, "err": 0, "keep": 41943040}));
    client.handled();
    let after = fs::metadata(&out).unwrap();
    assert_eq!(after.len(), before.len());
    assert!(after.blocks() * 512 < before.blocks() * 512 / 2, "given back once no longer kept: {} then {}", before.blocks(), after.blocks());
    assert_eq!(client.said.clone().map(place), Some(json!({"op": "attached", "out": 0, "err": 0, "keep": null})), "where it began, said first");
    // The next station, after a crash: told what was acknowledged and kept, both from the same ack.
    client.send(json!({"op": "ack", "out": 41943040, "err": 0, "keep": 1000}));
    client.leave();
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    // The first it sends on an attach.
    let mut line = String::new();
    client.reader.read_line(&mut line).unwrap();
    assert_eq!(place(serde_json::from_str(&line).unwrap()), json!({"op": "attached", "out": 41943040, "err": 0, "keep": 1000}));
    client.write(b"go\n");
    let ([more, _], exit) = client.until_exit([41943040, 0]);
    assert_eq!(more, b"after\n");
    assert_eq!(exit["code"], 0);
}

#[test]
fn an_ack_on_a_connection_replaced_moves_nothing() {
    let runner = Runner::start("stale-ack", "printf 'one\\ntwo\\n'; read x");
    let mut old = runner.connect();
    old.send(json!({"op": "attach"}));
    let (mut at, mut got) = ([0, 0], [vec![], vec![]]);
    old.read_until(&mut at, &mut got, 0, 8);
    old.send(json!({"op": "ack", "out": 4, "err": 0, "keep": 0}));
    old.handled();
    // Another station attaches; the one before, not knowing, acknowledges the rest afterwards.
    let mut new = runner.connect();
    new.send(json!({"op": "attach"}));
    // It is sent what the one before had not acknowledged, "two\n" from 4, by the thread that pushes, in its own time:
    // read before the runner is asked whether it has handled the attach. Not read, it came after the refusal and
    // was left there, or before it on a busy Mac, and `handled` took it for the refusal (42942838163).
    let (mut again_at, mut again) = ([4, 0], [vec![], vec![]]);
    new.read_until(&mut again_at, &mut again, 0, 4);
    assert_eq!(again[0], b"two\n");
    new.handled();
    // (its connection may be closed by now: what it sends is lost, or read and refused)
    let _ = old.writer.write_all(format!("{}\n", json!({"op": "ack", "out": 8, "err": 0, "keep": 4})).as_bytes());
    std::thread::sleep(std::time::Duration::from_millis(100));
    let mut next = runner.connect();
    next.send(json!({"op": "attach"}));
    let mut line = String::new();
    next.reader.read_line(&mut line).unwrap();
    assert_eq!(place(serde_json::from_str(&line).unwrap()), json!({"op": "attached", "out": 4, "err": 0, "keep": 0}), "where the current one stood: the old one's late ack taken from nobody");
}

/// The first line a connection is sent as it attaches.
fn attached(client: &mut Client) -> Value {
    client.send(json!({"op": "attach"}));
    let mut line = String::new();
    client.reader.read_line(&mut line).unwrap();
    serde_json::from_str(&line).unwrap()
}

#[test]
fn what_a_connection_had_sent_is_done_before_the_next_one_is_heard() {
    // The one before is closed as the next one comes, or still open.
    for closed in [true, false] {
        let runner = Runner::start(&format!("late-{closed}"), "printf 'one\\ntwo\\n'; while read x; do echo \"got $x\"; done");
        let mut old = runner.connect();
        old.send(json!({"op": "attach"}));
        let (mut at, mut got) = ([0, 0], [vec![], vec![]]);
        old.read_until(&mut at, &mut got, 0, 8);
        old.handled();
        let (mut new, old) = runner.held(|| {
            old.send(json!({"op": "ack", "out": 8, "err": 0, "keep": 4}));
            old.write(b"go\n");
            // Asked by the connection for itself: the next one hears nothing of it.
            old.send(json!({"op": "nothing"}));
            old.send(json!({"op": "attach"}));
            // Not whole: its line has no end.
            old.writer.write_all(format!("{}", json!({"op": "write", "data": B64.encode("half\n")})).as_bytes()).unwrap();
            (runner.connect(), (!closed).then_some(old))
        });
        assert_eq!(place(attached(&mut new)), json!({"op": "attached", "out": 8, "err": 0, "keep": 4}), "closed: {closed}");
        new.write(b"more\n");
        new.send(json!({"op": "close_stdin"}));
        // Each input once and in order, the half one never.
        let ([out, _], exit) = new.until_exit([8, 0]);
        assert_eq!(String::from_utf8(out).unwrap(), "got go\ngot more\n", "closed: {closed}");
        assert_eq!(exit["code"], 0);
        drop(old);
    }
}

#[test]
fn a_write_taken_is_named_to_the_next_station() {
    let runner = Runner::start("marks", "while read x; do echo \"got $x\"; done");
    let mut old = runner.connect();
    assert_eq!(place(attached(&mut old)), json!({"op": "attached", "out": 0, "err": 0, "keep": null}), "none taken: said as before");
    old.send(json!({"op": "write", "data": B64.encode("one\n"), "mark": "first \"中\""}));
    old.write(b"no mark\n");
    // Refused: the agent never has it.
    old.send(json!({"op": "write", "data": "not base64!", "mark": "refused"}));
    while old.recv().expect("connection ended")["op"] != "error" {}
    // One the station had sent as it was ended, and one cut in the middle.
    let mut new = runner.held(|| {
        old.send(json!({"op": "write", "data": B64.encode("two\n"), "mark": "second"}));
        old.writer.write_all(format!("{}", json!({"op": "write", "data": B64.encode("half\n"), "mark": "half"})).as_bytes()).unwrap();
        drop(old);
        runner.connect()
    });
    let said = attached(&mut new);
    assert_eq!(said["marks"], json!(["first \"中\"", "second"]), "{said}");
    assert_eq!(said.get("read"), None, "none known to be read: said as before");
    // Said again to the one after, and a new runner has none of them.
    let mut third = runner.connect();
    assert_eq!(attached(&mut third)["marks"], said["marks"]);
    // Which was read goes with what is acknowledged, or not at all: an ack refused says neither.
    third.send(json!({"op": "ack", "out": 1 << 20, "read": ["first \"中\""]}));
    while third.recv().expect("connection ended")["op"] != "error" {}
    let mut fourth = runner.held(|| {
        third.send(json!({"op": "ack", "out": 0, "err": 0, "read": ["second", "not one of them"]}));
        drop(third);
        runner.connect()
    });
    let said_now = attached(&mut fourth);
    assert_eq!((&said_now["marks"], &said_now["read"]), (&said["marks"], &json!([1])), "{said_now}");
    let mut third = fourth;
    third.send(json!({"op": "close_stdin"}));
    let ([out, _], _) = third.until_exit([0, 0]);
    assert_eq!(String::from_utf8(out).unwrap(), "got one\ngot no mark\ngot two\n");
}

#[test]
fn a_connection_that_keeps_writing_does_not_hold_up_the_next_one() {
    let runner = Runner::start("writing", "read x; echo $x");
    let mut old = runner.connect();
    old.send(json!({"op": "attach"}));
    old.handled();
    let (begun, writes) = std::sync::mpsc::channel();
    let writer = std::thread::spawn(move || {
        let acks = "{\"op\":\"ack\",\"out\":0,\"err\":0}\n".repeat(1000);
        // Until the runner lets this connection go.
        while old.writer.write_all(acks.as_bytes()).is_ok() {
            let _ = begun.send(());
        }
    });
    writes.recv().unwrap();
    let mut new = runner.connect();
    assert_eq!(place(attached(&mut new)), json!({"op": "attached", "out": 0, "err": 0, "keep": null}));
    new.write(b"hi\n");
    let ([out, _], exit) = new.until_exit([0, 0]);
    assert_eq!(out, b"hi\n");
    assert_eq!(exit["code"], 0);
    writer.join().unwrap();
}

#[test]
fn an_ack_is_kept_though_its_connection_ends_with_output_unread() {
    // More output than a socket holds: the runner is still sending it as the connection ends.
    let runner = Runner::start("unread", "head -c 1048576 /dev/zero | tr '\\0' a; read x");
    let mut old = runner.connect();
    old.send(json!({"op": "attach"}));
    let (mut at, mut got) = ([0, 0], [vec![], vec![]]);
    old.read_until(&mut at, &mut got, 0, 1);
    runner.held(|| {
        old.send(json!({"op": "ack", "out": at[0], "err": 0}));
        drop(old);
    });
    let mut new = runner.connect();
    assert_eq!(attached(&mut new)["out"], at[0]);
}

#[test]
fn stdin_is_written_and_closed() {
    let runner = Runner::start("stdin", "cat; echo end");
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    client.write(b"hello\n");
    let (mut at, mut got) = ([0, 0], [vec![], vec![]]);
    client.read_until(&mut at, &mut got, 0, 6);
    assert_eq!(got[0], b"hello\n");
    client.send(json!({"op": "write", "data": "not base64!"}));
    assert_eq!(client.recv().unwrap()["op"], "error");
    client.send(json!({"op": "close_stdin"}));
    let ([out, _], exit) = client.until_exit(at);
    assert_eq!(out, b"end\n");
    assert_eq!(exit["code"], 0);
}

/// The agent starts a background sleep and says its pid.
fn agent_with_grandchild(name: &str) -> (Runner, Client, i64) {
    let runner = Runner::start(name, "sleep 30 >/dev/null 2>&1 & echo $!; wait");
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    let mut got = [vec![], vec![]];
    let mut at = [0, 0];
    while !got[0].ends_with(b"\n") {
        let want = got[0].len() + 1;
        client.read_until(&mut at, &mut got, 0, want);
    }
    let grandchild: i64 = String::from_utf8(got[0].clone()).unwrap().trim().parse().unwrap();
    assert!(alive(grandchild));
    (runner, client, grandchild)
}

#[test]
fn signal_to_the_group_takes_the_grandchild_too() {
    let (_runner, mut client, grandchild) = agent_with_grandchild("group");
    client.send(json!({"op": "signal", "signal": "TERM", "group": true}));
    let (_, exit) = client.until_exit([0, 0]);
    // The output was had already; nothing more comes before the exit.
    assert_eq!(exit, json!({"op": "exit", "code": null, "signal": "TERM"}));
    ends(grandchild);
    client.send(json!({"op": "signal", "signal": "TERM"}));
    assert_eq!(client.recv().unwrap()["error"], "signal: the agent has exited");
    client.send(json!({"op": "signal", "signal": "STOP"}));
    assert_eq!(client.recv().unwrap()["op"], "error");
}

#[test]
#[ignore = "side: that a process was not signalled shows only as it living on for a while (main.rs's test has whom a signal goes to)"]
fn signal_to_the_agent_alone_leaves_the_grandchild() {
    let (runner, mut client, grandchild) = agent_with_grandchild("alone");
    client.send(json!({"op": "signal", "signal": "TERM", "group": false}));
    let (_, exit) = client.until_exit([0, 0]);
    assert_eq!(exit["signal"], "TERM");
    std::thread::sleep(std::time::Duration::from_millis(100));
    assert!(alive(grandchild), "only the agent was signalled");
    // The group outlives its leader: it can still be ended by pgid.
    client.send(json!({"op": "signal", "signal": "KILL", "group": true}));
    ends(grandchild);
    drop(runner);
}

#[test]
fn done_after_the_exit_removes_the_files_and_ends_the_runner() {
    let mut runner = Runner::start("done", "printf hi");
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    let ([out, _], _) = client.until_exit([0, 0]);
    assert_eq!(out, b"hi");
    client.send(json!({"op": "done"}));
    assert_eq!(runner.exited(), 0);
    assert!(runner.files().is_empty(), "{:?}", runner.files());
    assert!(client.recv().is_none());
}

#[test]
fn done_while_running_ends_nothing_and_cleans_up_once_the_agent_exits() {
    let mut runner = Runner::start("done-early", "read x");
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    client.send(json!({"op": "done"}));
    client.handled();
    assert!(alive(runner.pid("pid")));
    assert_eq!(runner.files().len(), 4);
    client.write(b"x\n");
    assert_eq!(runner.exited(), 0);
    assert!(runner.files().is_empty(), "{:?}", runner.files());
}

#[test]
fn a_new_connection_replaces_the_old() {
    let runner = Runner::start("replace", "read x; echo $x");
    let mut first = runner.connect();
    first.send(json!({"op": "attach"}));
    let mut second = runner.connect();
    second.send(json!({"op": "attach"}));
    assert!(first.recv().is_none(), "the old connection is closed");
    second.write(b"hi\n");
    let ([out, _], exit) = second.until_exit([0, 0]);
    assert_eq!(out, b"hi\n");
    assert_eq!(exit["code"], 0);
}

#[test]
fn after_the_exit_without_done_it_cleans_up_by_itself() {
    let mut runner = Runner::start_with("linger", &["--linger-ms", "300"], "exit 0");
    assert_eq!(runner.exited(), 0);
    assert!(runner.files().is_empty(), "{:?}", runner.files());
}

/// Starts the runner from a shell; returns the shell and the ready line (on the stdout the runner has of the shell).
fn start_from_shell(dir: &Path, after: &str, own_group: bool) -> (Child, Value) {
    let mut command = Command::new("/bin/sh");
    command
        .args(["-c", &format!("\"$@\" & {after}"), "sh", &bin(), "--dir", dir.to_str().unwrap(), "--id", "a", "--", "/bin/sh", "-c", "read x; echo got $x"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped());
    if own_group {
        command.process_group(0);
    }
    let mut shell = command.spawn().unwrap();
    let mut line = String::new();
    BufReader::new(shell.stdout.take().unwrap()).read_line(&mut line).unwrap();
    let info = serde_json::from_str(&line).unwrap_or_else(|e| panic!("ready line {line:?}: {e}"));
    (shell, info)
}

fn still_works(runner: &Runner) {
    assert!(alive(runner.pid("runner")));
    assert!(alive(runner.pid("pid")));
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    client.write(b"hi\n");
    let ([out, _], exit) = client.until_exit([0, 0]);
    assert_eq!(out, b"got hi\n");
    assert_eq!(exit["code"], 0);
}

#[test]
fn the_runner_outlives_the_process_that_started_it() {
    let dir = tmpdir("parent");
    let (mut shell, info) = start_from_shell(&dir, "exit 0", false);
    assert!(shell.wait().unwrap().success());
    let runner = Runner { dir, info, child: None };
    // Its parent gone, it is taken up by init/launchd (or a Linux subreaper such as systemd --user).
    let ppid = Command::new("ps").args(["-o", "ppid=", "-p", &runner.pid("runner").to_string()]).output().unwrap();
    let ppid_num: u32 = String::from_utf8_lossy(&ppid.stdout).trim().parse().unwrap();
    #[cfg(target_os = "macos")]
    assert_eq!(ppid_num, 1);
    #[cfg(target_os = "linux")]
    assert!(ppid_num != shell.id() && unsafe { libc::kill(ppid_num as i32, 0) == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM) });
    still_works(&runner);
}

#[test]
fn the_agent_survives_its_starter_killed_with_its_whole_group() {
    let dir = tmpdir("setsid");
    let (mut shell, info) = start_from_shell(&dir, "sleep 30", true);
    let runner = Runner { dir, info, child: None };
    // The runner was started inside the shell's group, and left it.
    assert_ne!(unsafe { libc::getpgid(runner.pid("runner") as i32) }, shell.id() as i32);
    unsafe { libc::kill(-(shell.id() as i32), libc::SIGKILL) };
    shell.wait().unwrap();
    // Not of the group by then: a kill to it would have ended the runner before it could answer.
    still_works(&runner);
}

#[test]
fn a_runner_started_as_a_group_leader_forks_to_leave_the_session() {
    let dir = tmpdir("leader");
    let mut child = Command::new(bin())
        .args(["--dir", dir.to_str().unwrap(), "--id", "a", "--", "/bin/sh", "-c", "read x; echo got $x"])
        .stdout(Stdio::piped())
        .process_group(0)
        .spawn()
        .unwrap();
    let info = ready_line(child.stdout.take().unwrap());
    assert!(child.wait().unwrap().success(), "the parent half exits 0 once the runner is ready");
    let runner = Runner { dir, info, child: None };
    assert_ne!(runner.pid("runner"), child.id() as i64);
    assert_eq!(unsafe { libc::getsid(runner.pid("runner") as i32) } as i64, runner.pid("runner"));
    still_works(&runner);
}

#[test]
fn a_start_that_fails_says_why_and_leaves_nothing() {
    let dir = tmpdir("fail");
    let out = Command::new(bin()).args(["--dir", dir.to_str().unwrap(), "--id", "a", "--", "/nonexistent/agent"]).output().unwrap();
    assert_eq!(out.status.code(), Some(1));
    assert!(out.stdout.is_empty());
    assert!(String::from_utf8_lossy(&out.stderr).contains("cannot start /nonexistent/agent"), "{}", String::from_utf8_lossy(&out.stderr));
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);
    let _ = fs::remove_dir_all(&dir);

    let usage = Command::new(bin()).args(["--id", "a", "--", "/bin/true"]).output().unwrap();
    assert_eq!(usage.status.code(), Some(2));

    // A group leader's failure is reported by the parent half too.
    let out = Command::new(bin()).args(["--dir", dir.to_str().unwrap(), "--id", "a", "--", "/nonexistent/agent"]).process_group(0).output().unwrap();
    assert_eq!(out.status.code(), Some(1));
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn a_pid_taken_by_a_later_process_does_not_hold_the_id() {
    let dir = tmpdir("reused");
    fs::create_dir_all(&dir).unwrap();
    let mut later = Command::new("/bin/sleep").args(["1000"]).stdin(Stdio::piped()).stdout(Stdio::null()).spawn().unwrap();
    // As a runner gone long ago left it, its pid given to a process started since.
    fs::write(dir.join("a.json"), json!({ "id": "a", "runner": later.id(), "startedAt": 1 }).to_string()).unwrap();
    let mut child = Command::new(bin()).args(["--dir", dir.to_str().unwrap(), "--id", "a", "--"]).args(["/bin/sh", "-c", "read x"]).stdout(Stdio::piped()).spawn().unwrap();
    let info = ready_line(child.stdout.take().unwrap());
    let runner = Runner { dir, info, child: Some(child) };
    assert_ne!(runner.pid("runner"), i64::from(later.id()));
    later.kill().unwrap();
    later.wait().unwrap();
}

#[test]
fn a_second_runner_for_a_live_id_is_refused() {
    let runner = Runner::start("twice", "read x");
    let out = Command::new(bin()).args(["--dir", runner.dir.to_str().unwrap(), "--id", "a", "--", "/bin/true"]).output().unwrap();
    assert_eq!(out.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&out.stderr).contains("already"));
    assert!(alive(runner.pid("pid")));
    assert_eq!(runner.files().len(), 4);
}

/// Everything left of `dir`'s file system taken: a file written until there is no room.
#[cfg(target_os = "linux")]
fn fill(dir: &Path) -> PathBuf {
    let path = dir.join("filler");
    let mut file = fs::File::create(&path).unwrap();
    loop {
        match file.write(&[0; 4096]) {
            Ok(n) => assert!(n > 0),
            Err(e) => {
                assert_eq!(e.raw_os_error(), Some(libc::ENOSPC), "{e}");
                return path;
            }
        }
    }
}

#[cfg(target_os = "linux")]
#[test]
fn output_waits_for_room_on_a_full_disk_and_none_of_it_is_lost() {
    // Its own file system, so filling it stops nothing but this runner (scripts/test.sh mounts it).
    let small = PathBuf::from(std::env::var("STILLFAIL_RUNNER_SMALL_DIR").expect("STILLFAIL_RUNNER_SMALL_DIR"));
    // Both streams, more than a chunk of stdout, and the agent still there after: it answers what it is sent.
    let script = "printf 'before\\n'; read x; printf oops >&2; head -c 100000 /dev/zero | tr '\\0' x; read y; printf \"$y\"";
    let runner = Runner::start_in(small.join("full"), &["--settle-ms", "86400000"], script);
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    let (mut at, mut got) = ([0, 0], [vec![], vec![]]);
    client.read_until(&mut at, &mut got, 0, 7);
    let filler = fill(&small);
    client.write(b"go\n");
    let said = client.recv().expect("connection ended");
    assert_eq!(said, json!({"op": "error", "error": "waiting for disk space"}), "nothing of it is lost or cut");
    fs::remove_file(filler).unwrap();
    client.write(b"after\n");
    let exit = loop {
        let message = client.recv().expect("connection ended before the exit");
        match message["op"].as_str() {
            Some("exit") => break message,
            // The other stream's own wait.
            Some("error") => assert_eq!(message["error"], "waiting for disk space"),
            _ => client.take(message, &mut at, &mut got),
        }
    };
    assert_eq!(exit["code"], 0);
    let out = [&b"before\n"[..], &[b'x'; 100_000], b"after"].concat();
    assert!(got[0] == out, "{} bytes of stdout", got[0].len());
    assert_eq!(got[1], b"oops");
    assert!(fs::read(runner.dir.join("a.out")).unwrap() == out, "the file holds the same bytes");
}

#[test]
fn draining_client_acks_does_not_deadlock_while_stdout_tx_is_backpressured() {
    // Emit 1 MiB of stdout and let the child finish with zero acks so the entire 1 MiB sits ready
    // in the runner's log; reattaching then immediately backpressures tx without any sleep.
    let runner = Runner::start("fullduplex", "dd if=/dev/zero bs=4096 count=256 2>/dev/null | tr '\\0' 'a'");
    let mut warm = runner.connect();
    warm.send(json!({"op": "attach"}));
    let (got, _) = warm.until_exit([0, 0]);
    assert_eq!(got[0].len(), 1_048_576);
    warm.leave();

    let mut stream = UnixStream::connect(runner.info["socket"].as_str().unwrap()).unwrap();
    stream.set_write_timeout(Some(std::time::Duration::from_secs(2))).unwrap();
    stream.write_all(b"{\"op\":\"attach\"}\n").unwrap();
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    let attached: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(attached["op"], "attached");

    // Read the first replayed stdout frame to confirm replay is underway and capture a non-zero offset.
    let first_end = loop {
        line.clear();
        assert!(reader.read_line(&mut line).unwrap() > 0);
        let frame: Value = serde_json::from_str(&line).unwrap();
        if frame["op"] == "out" && frame["stream"] == "out" {
            let n = B64.decode(frame["data"].as_str().unwrap()).unwrap().len();
            break frame["at"].as_u64().unwrap() + n as u64;
        }
    };
    assert!(first_end > 1);

    // Blast >64 KiB of ack lines (8x macOS's 8 KiB Unix socket buffer) while stdout replay is
    // backpressured, advancing to `first_end` only on the very last line before half-closing.
    let small_ack = b"{\"op\":\"ack\",\"out\":1,\"err\":0}\n";
    for _ in 0..2399 {
        stream.write_all(small_ack).unwrap();
    }
    let final_ack = format!("{{\"op\":\"ack\",\"out\":{first_end},\"err\":0}}\n");
    stream.write_all(final_ack.as_bytes()).unwrap();
    stream.shutdown(std::net::Shutdown::Write).unwrap();

    // Drain until EOF: every frame delivered before close must remain valid JSON (no truncation).
    loop {
        line.clear();
        if reader.read_line(&mut line).unwrap() == 0 {
            break;
        }
        let frame: Value = serde_json::from_str(&line).unwrap();
        assert!(frame["op"].is_string(), "expected valid frame: {frame}");
    }
    drop(reader);
    drop(stream);

    // Reconnect and verify the non-zero ack sent before half-close was processed, not dropped,
    // and that all remaining stdout bytes + exit arrive intact from that offset.
    let mut second = UnixStream::connect(runner.info["socket"].as_str().unwrap()).unwrap();
    second.write_all(b"{\"op\":\"attach\"}\n").unwrap();
    let mut second_reader = BufReader::new(second);
    line.clear();
    second_reader.read_line(&mut line).unwrap();
    let reattached: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(reattached["op"], "attached");
    assert_eq!(reattached["out"].as_u64(), Some(first_end));

    let mut resumed = first_end as usize;
    loop {
        line.clear();
        assert!(second_reader.read_line(&mut line).unwrap() > 0);
        let frame: Value = serde_json::from_str(&line).unwrap();
        match frame["op"].as_str() {
            Some("out") if frame["stream"] == "out" => {
                resumed += B64.decode(frame["data"].as_str().unwrap()).unwrap().len();
            }
            Some("exit") => break,
            _ => {}
        }
    }
    assert_eq!(resumed, 1_048_576);
}

/// What a runner ended by the system leaves of it: which run of it that was.
fn told(runner: &Runner) -> Option<String> {
    fs::read_to_string(runner.dir.join("a.told")).ok()
}

fn run_of(runner: &Runner) -> String {
    format!("{} {}", runner.pid("runner"), runner.info["startedAt"].as_u64().unwrap())
}

fn signal(pid: i64, sig: i32) {
    assert!(pid > 1);
    assert_eq!(unsafe { libc::kill(pid as i32, sig) }, 0);
}

/// How the runner ended: the signal that ended it.
fn ended_by(runner: &mut Runner) -> Option<i32> {
    use std::os::unix::process::ExitStatusExt;
    runner.child.as_mut().unwrap().wait().unwrap().signal()
}

#[test]
fn a_runner_the_system_ends_says_which_run_it_was_and_ends_as_before() {
    let mut runner = Runner::start("told", "exec cat");
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    client.write(b"x\n");
    assert_eq!(client.recv().unwrap()["op"], "out");
    assert_eq!(client.said.as_ref().unwrap()["run"], json!(run_of(&runner)));
    assert_eq!(told(&runner), None);
    signal(runner.pid("runner"), libc::SIGTERM);
    // The mark is there by the time the station sees the line drop.
    assert!(client.recv().is_none());
    assert_eq!(told(&runner), Some(run_of(&runner)));
    assert_eq!(ended_by(&mut runner), Some(libc::SIGTERM));
}

#[test]
fn a_runner_killed_outright_leaves_no_mark() {
    let mut runner = Runner::start("untold", "exec cat");
    signal(runner.pid("runner"), libc::SIGKILL);
    assert_eq!(ended_by(&mut runner), Some(libc::SIGKILL));
    assert_eq!(told(&runner), None);
}

#[test]
fn a_mark_an_earlier_run_left_is_gone_as_the_next_begins() {
    let dir = tmpdir("told-old");
    fs::create_dir_all(&dir).unwrap();
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
    fs::write(dir.join("a.told"), "4242 1").unwrap();
    let mut runner = Runner::start_in(dir, &[], "exec cat");
    assert_eq!(told(&runner), None);
    signal(runner.pid("runner"), libc::SIGKILL);
    ended_by(&mut runner);
    assert_eq!(told(&runner), None);
}

#[test]
fn a_mark_that_cannot_be_written_keeps_no_runner_from_ending() {
    let mut runner = Runner::start("told-full", "exec cat");
    fs::create_dir(runner.dir.join("a.told")).unwrap();
    signal(runner.pid("runner"), libc::SIGTERM);
    assert_eq!(ended_by(&mut runner), Some(libc::SIGTERM));
}
