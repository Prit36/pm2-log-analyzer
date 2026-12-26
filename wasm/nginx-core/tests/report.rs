//! Reports on small made-up logs.

use nginx_core::{Engine, Filters, report};

/// Requests of several days, some with timings and some with lines that need the slow way.
fn log() -> String {
    let mut log = String::new();
    for number in 0..3000u32 {
        let (day, hour, minute) = (5 + number / 1200, number / 50 % 24, number % 60);
        let stamp = format!("{day:02}/Jan/2026:{hour:02}:{minute:02}:00 +0000");
        let client = format!("192.0.2.{}", number * 7 % 90);
        let agent = ["curl/8.5.0", "Mozilla/5.0 (Windows NT 10.0)", r#"a \"b\""#];
        let agent = agent[number as usize % 3];
        let line = match number % 9 {
            0 => format!("not an access log line {number}"),
            1 => format!(
                r#"{client} - - [{stamp}] "POST /orders/{number}?page=2 HTTP/1.1" 502 17 "-" "{agent}" rt=0.{:03} urt=0.250, 0.500"#,
                number % 1000
            ),
            2 => format!(
                r#"{client} - bob [{stamp}] "GET /caf\xC3\xA9 HTTP/2.0" 404 5000000000 "https://shop.example/a" "{agent}""#
            ),
            _ => format!(
                r#"{client} - - [{stamp}] "GET /users/{}/posts HTTP/1.1" 200 {} "-" "{agent}" rt=0.500"#,
                number % 400,
                number % 77
            ),
        };
        log.push_str(&line);
        log.push('\n');
    }
    log
}

const FILTERS: [&str; 7] = [
    r#"{"topN":50}"#,
    r#"{"topN":50,"normalizeMode":"exact","sortKey":"path","sortDir":"asc"}"#,
    r#"{"topN":3,"statusFamily":"5xx","requests":20,"requestSort":"duration"}"#,
    r#"{"topN":50,"minMs":400,"metric":"upstream"}"#,
    r#"{"topN":50,"dateFilter":"2026-01-06","methods":["GET"]}"#,
    r#"{"topN":50,"query":"orders","sourceSort":"bytes"}"#,
    r#"{"topN":50,"focus":[{"field":"client","values":["192.0.2.7"],"label":"192.0.2.7"}]}"#,
];

/// Every report on the lines of `parts`, each of which `feed` gives to an engine of its own.
fn reports(parts: &[&str], feed: impl Fn(&mut Engine, &str)) -> Vec<String> {
    let mut engines: Vec<Engine> = parts.iter().map(|_| Engine::default()).collect();
    let mut unread = Vec::new();
    for (engine, part) in engines.iter_mut().zip(parts) {
        feed(engine, part);
        engine.end_log();
        unread.extend(engine.take_unread());
    }
    let reports = FILTERS.map(|filters| {
        let filters: Filters = json_core::parse(filters).unwrap();
        let partials = engines
            .iter_mut()
            .map(|engine| engine.aggregate(&filters))
            .collect();
        json_core::to_string(&report(partials, &unread, &filters))
    });
    reports.into()
}

#[test]
fn any_split_gives_the_same_report() {
    let log = log();
    let whole = reports(&[&log], |engine, lines| engine.feed(lines.as_bytes()));
    let pieces = reports(&[&log], |engine, lines| {
        for bytes in lines.as_bytes().chunks(13) {
            engine.feed(bytes);
        }
    });
    let cuts = [log.len() / 7, log.len() / 2].map(|at| at + log[at..].find('\n').unwrap() + 1);
    let parts = [&log[..cuts[0]], &log[cuts[0]..cuts[1]], &log[cuts[1]..]];
    let several = reports(&parts, |engine, lines| {
        engine.feed(lines.trim_end().as_bytes());
    });
    for (filters, whole) in FILTERS.iter().zip(whole.iter().zip(pieces).zip(several)) {
        let ((whole, pieces), several) = whole;
        assert!(*whole == pieces, "fed in pieces, with {filters}");
        assert!(*whole == several, "{filters}\n{whole}\n{several}");
    }
}

#[test]
fn reports_what_the_lines_say() {
    let log = r#"192.0.2.1 - - [05/Jan/2026:10:00:00 +0000] "GET /users/17 HTTP/1.1" 200 100 "-" "curl/8.5.0" rt=0.010
192.0.2.1 - - [05/Jan/2026:10:59:59 +0000] "GET /users/18?full=1 HTTP/1.1" 404 50 "https://shop.example/a" "curl/8.5.0" rt=0.030
192.0.2.2 - - [06/Jan/2026:23:00:00 +0000] "OPTIONS /users HTTP/1.1" 500 5000000000 "-" "-" rt=- urt=-
what is this"#;
    let mut engine = Engine::default();
    engine.feed(log.as_bytes());
    engine.end_log();
    let unread = engine.take_unread();
    let mut report = |filters: &str| {
        let filters: Filters = json_core::parse(filters).unwrap();
        json_core::to_string(&report(vec![engine.aggregate(&filters)], &unread, &filters))
    };
    let has = |report: &str, part: &str| assert!(report.contains(part), "{part} in {report}");

    let all = report(r#"{"topN":50}"#);
    has(
        &all,
        r#""summary":{"count":3,"errorCount":2,"serverErrorCount":1,"bodyBytes":5000000150,"uniqueClients":2"#,
    );
    // A missing time is not a time of zero.
    has(&all, r#""requestTime":{"count":2,"totalMs":40,"avgMs":20,"#);
    has(&all, r#""dates":["2026-01-05","2026-01-06"]"#);
    has(&all, r#""methods":["GET","OPTIONS"]"#);
    has(&all, r#""path":"/users/:id""#);
    has(&all, "what is this");
    assert!(!all.contains("/users/17"));

    let exact = report(r#"{"topN":50,"normalizeMode":"exact","statusCode":404}"#);
    has(&exact, r#""summary":{"count":1,"errorCount":1"#);
    has(&exact, r#""path":"/users/18?full=1""#);
}
