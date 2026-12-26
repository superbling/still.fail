//! What the launcher tells the station it starts of itself (`--launcher-…`, read by pion/station-host/host_main/src/main.pion):
//! every switch the station checks with `args.contains("--launcher-...")` is passed unconditionally by `launcher_args` in
//! `pion/launcher/launcher/src/run.pion`, and `--launcher-installer` only inside `if pipe == ""`.

const RUN_PION: &str = include_str!("../../../launcher/src/run.pion");
const STATION: &str = include_str!("../../../../station-host/host_main/src/main.pion");

/// Strip `//` line comments while preserving string literals and line breaks.
fn strip_line_comments(src: &str) -> String {
    let mut out = String::with_capacity(src.len());
    let mut chars = src.char_indices().peekable();
    let mut in_string = false;
    let mut escaped = false;
    while let Some((_, ch)) = chars.next() {
        if in_string {
            out.push(ch);
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            continue;
        }
        if ch == '"' {
            in_string = true;
            out.push(ch);
        } else if ch == '/' && chars.peek().is_some_and(|&(_, next)| next == '/') {
            for (_, skipped) in chars.by_ref() {
                if skipped == '\n' {
                    out.push('\n');
                    break;
                }
            }
        } else {
            out.push(ch);
        }
    }
    out
}

/// Find the byte index of the `}` matching the `{` at `open_idx`, ignoring braces inside string literals.
fn find_matching_brace(src: &str, open_idx: usize) -> Result<usize, String> {
    let mut depth = 0usize;
    let mut in_string = false;
    let mut escaped = false;
    for (i, ch) in src[open_idx..].char_indices() {
        if in_string {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            continue;
        }
        match ch {
            '"' => in_string = true,
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return Ok(open_idx + i);
                }
            }
            _ => {}
        }
    }
    Err("unclosed brace in run.pion".to_string())
}

/// The flags the station goes by that are only said (no value after them): `args.contains("--launcher-…")`.
fn said_flags(station_src: &str) -> Vec<String> {
    station_src
        .split("args.contains(\"")
        .skip(1)
        .filter_map(|rest| rest.split('"').next())
        .filter(|f| f.starts_with("--launcher-"))
        .map(str::to_string)
        .collect()
}

/// Extract the body of `fn launcher_args(...) { ... }` from comment-stripped `run.pion`.
fn launcher_args_body(clean_src: &str) -> Result<&str, String> {
    let start = clean_src
        .find("fn launcher_args(")
        .ok_or_else(|| "run.pion does not define fn launcher_args".to_string())?;
    let rest = &clean_src[start..];
    let open = rest
        .find('{')
        .ok_or_else(|| "fn launcher_args has no opening brace".to_string())?;
    let close = find_matching_brace(clean_src, start + open)?;
    Ok(&clean_src[start + open + 1..close])
}

fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn skip_ws(s: &str, mut i: usize) -> usize {
    let bytes = s.as_bytes();
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    i
}

/// Match `if pipe == "" {` (returning `Ok(Some((true, open_brace_idx)))`) or `if pipe != "" {`
/// (returning `Ok(Some((false, open_brace_idx)))`) starting at byte index `start`.
fn match_pipe_branch(s: &str, start: usize) -> Option<(bool, usize)> {
    let bytes = s.as_bytes();
    if start > 0 && is_ident_byte(bytes[start - 1]) {
        return None;
    }
    if !s[start..].starts_with("if") {
        return None;
    }
    let after_if = start + 2;
    if after_if >= bytes.len() || !bytes[after_if].is_ascii_whitespace() {
        return None;
    }
    let i = skip_ws(s, after_if);
    if !s[i..].starts_with("pipe") {
        return None;
    }
    let after_pipe = i + 4;
    if after_pipe < bytes.len() && is_ident_byte(bytes[after_pipe]) {
        return None;
    }
    let i = skip_ws(s, after_pipe);
    let (is_unix, after_op) = if s[i..].starts_with("==") {
        (true, i + 2)
    } else if s[i..].starts_with("!=") {
        (false, i + 2)
    } else {
        return None;
    };
    let i = skip_ws(s, after_op);
    if !s[i..].starts_with("\"\"") {
        return None;
    }
    let i = skip_ws(s, i + 2);
    if i < bytes.len() && bytes[i] == b'{' {
        Some((is_unix, i))
    } else {
        None
    }
}

/// Split a comment-stripped `launcher_args` body into `(unconditional, unix_only, win_only)`.
fn split_pipe_branches(body: &str) -> Result<(String, String, String), String> {
    let mut unconditional = String::with_capacity(body.len());
    let mut unix_only = String::new();
    let mut win_only = String::new();
    let mut i = 0usize;
    let mut in_string = false;
    let mut escaped = false;
    let bytes = body.as_bytes();

    while i < bytes.len() {
        let ch = body[i..].chars().next().unwrap();
        if in_string {
            unconditional.push(ch);
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            i += ch.len_utf8();
            continue;
        }
        if ch == '"' {
            in_string = true;
            unconditional.push(ch);
            i += 1;
            continue;
        }
        if let Some((is_unix, open)) = match_pipe_branch(body, i) {
            let close = find_matching_brace(body, open)?;
            let dst = if is_unix { &mut unix_only } else { &mut win_only };
            dst.push_str(&body[open + 1..close]);
            dst.push('\n');

            let mut next = close + 1;
            let after_ws = skip_ws(body, next);
            if body[after_ws..].starts_with("else") {
                let after_else = after_ws + 4;
                if after_else >= bytes.len() || !is_ident_byte(bytes[after_else]) {
                    let brace = skip_ws(body, after_else);
                    if brace < bytes.len() && bytes[brace] == b'{' {
                        let else_close = find_matching_brace(body, brace)?;
                        let else_dst = if is_unix { &mut win_only } else { &mut unix_only };
                        else_dst.push_str(&body[brace + 1..else_close]);
                        else_dst.push('\n');
                        next = else_close + 1;
                    }
                }
            }
            unconditional.push(' ');
            i = next;
            continue;
        }
        unconditional.push(ch);
        i += ch.len_utf8();
    }
    Ok((unconditional, unix_only, win_only))
}

/// Extract all double-quoted string literal values from comment-stripped source.
fn string_literals(src: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut chars = src.chars();
    while let Some(ch) = chars.next() {
        if ch != '"' {
            continue;
        }
        let mut lit = String::new();
        let mut escaped = false;
        for c in chars.by_ref() {
            if escaped {
                lit.push(c);
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == '"' {
                out.push(lit);
                break;
            } else {
                lit.push(c);
            }
        }
    }
    out
}

fn check_launcher_args(station_src: &str, run_pion_src: &str) -> Result<(), String> {
    let flags = said_flags(station_src);
    let clean = strip_line_comments(run_pion_src);
    let body = launcher_args_body(&clean)?;
    let (unconditional, unix_only, win_only) = split_pipe_branches(body)?;
    let uncond_lits = string_literals(&unconditional);
    let unix_lits = string_literals(&unix_only);
    let win_lits = string_literals(&win_only);

    for flag in &flags {
        if !uncond_lits.iter().any(|s| s == flag) {
            return Err(format!(
                "run.pion launcher_args does not unconditionally pass {flag} (unix_only={unix_only:?})"
            ));
        }
    }
    // Windows' installer runs as a scheduled task the station registers, which the launcher does not start:
    // `--launcher-installer` must appear only inside `if pipe == ""` (or the `else` of `if pipe != ""`).
    let installer = |lits: &[String]| lits.iter().filter(|s| s.as_str() == "--launcher-installer").count();
    let (uncond_n, unix_n, win_n) = (installer(&uncond_lits), installer(&unix_lits), installer(&win_lits));
    if uncond_n != 0 || win_n != 0 || unix_n != 1 {
        return Err(format!(
            "--launcher-installer must appear exactly once in the Unix-only branch (unconditional={uncond_n}, unix={unix_n}, windows={win_n})"
        ));
    }
    Ok(())
}

#[test]
fn every_flag_the_station_goes_by_is_given_on_both_platforms() {
    let flags = said_flags(STATION);
    assert!(
        flags.contains(&"--launcher-carries".to_string()) && flags.contains(&"--launcher-heartbeat".to_string()),
        "{flags:?}"
    );
    check_launcher_args(STATION, RUN_PION).unwrap_or_else(|e| panic!("{e}"));
}

#[test]
fn comment_literals_do_not_satisfy_flag_checks() {
    let station = r#"args.contains("--launcher-sleep")"#;
    let fake_run = r#"
fn launcher_args(c : Config, pipe : String, ports : String) -> Array[String] {
  let args = ["run"]
  // args.push("--launcher-sleep")
  // if pipe == "" { args.push("--launcher-installer") }
  args
}
"#;
    let err = check_launcher_args(station, fake_run).unwrap_err();
    assert!(err.contains("--launcher-sleep"), "{err}");

    let only_installer_commented = r#"
fn launcher_args(c : Config, pipe : String, ports : String) -> Array[String] {
  let args = ["--launcher-sleep"]
  // if pipe == "" { args.push("--launcher-installer") }
  args
}
"#;
    let err = check_launcher_args(station, only_installer_commented).unwrap_err();
    assert!(err.contains("--launcher-installer"), "{err}");
}

#[test]
fn normal_flag_in_unix_only_branch_is_rejected() {
    let station = r#"args.contains("--launcher-sleep")"#;
    let fake_run = r#"
fn launcher_args(c : Config, pipe : String, ports : String) -> Array[String] {
  let args = ["run"]
  if pipe == "" {
    args.push("--launcher-sleep")
    args.push("--launcher-installer")
  }
  args
}
"#;
    let err = check_launcher_args(station, fake_run).unwrap_err();
    assert!(err.contains("--launcher-sleep"), "{err}");
}

#[test]
fn multiline_unix_installer_passes_and_else_or_unconditional_fails() {
    let station = r#"args.contains("--launcher-sleep")"#;
    let ok_multiline = r#"
fn launcher_args(c : Config, pipe : String, ports : String) -> Array[String] {
  let args = ["run", "--launcher-sleep"]
  if pipe == "" {
    args.push("--launcher-installer")
  }
  args
}
"#;
    assert!(check_launcher_args(station, ok_multiline).is_ok());

    let bad_else = r#"
fn launcher_args(c : Config, pipe : String, ports : String) -> Array[String] {
  let args = ["run", "--launcher-sleep"]
  if pipe == "" {
    args.push("--launcher-fds")
  } else {
    args.push("--launcher-installer")
  }
  args
}
"#;
    let err = check_launcher_args(station, bad_else).unwrap_err();
    assert!(err.contains("--launcher-installer"), "{err}");

    let bad_uncond = r#"
fn launcher_args(c : Config, pipe : String, ports : String) -> Array[String] {
  let args = ["run", "--launcher-sleep", "--launcher-installer"]
  args
}
"#;
    let err = check_launcher_args(station, bad_uncond).unwrap_err();
    assert!(err.contains("--launcher-installer"), "{err}");
}
