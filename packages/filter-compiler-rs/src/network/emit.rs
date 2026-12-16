//! Network-rule emitter — the glue layer that takes a lexed `NetworkRule`
//! plus its parsed options and produces a Chrome DNR rule.
//!
//! Responsibilities (only these; everything else belongs upstream or down):
//!   1. Run the options parser on the raw `$...` string.
//!   2. Decide whether the options set is *rule-fatal* (e.g. contains an
//!      `UnsupportedOption` — dropping the rule is safer than emitting a
//!      wrong one).
//!   3. Build the `DnrCondition` from the pattern + typed options.
//!   4. Pick `action` + `priority` from the block/allow × regular/important
//!      matrix below.
//!   5. Bundle the rule and all collected diagnostics into an [`EmitOutcome`]
//!      so the caller has one place to look.
//!
//! The caller (Phase 2 slice 5, in `lib.rs`) owns ID generation so that IDs
//! stay monotonic across the whole ruleset. The emitter just receives the
//! next ID and stamps it onto the rule.
//!
//! ### Priority ladder
//! Chrome resolves rule conflicts by numeric priority: higher wins, ties
//! are broken by action precedence (`allow` > `block`). The ladder we use:
//!
//! | Source shape          | Action | Priority |
//! |-----------------------|--------|----------|
//! | `||ads.com^`          | block  | 1        |
//! | `@@||good.com^`       | allow  | 2        |
//! | `||ads.com^$important`| block  | 3        |
//! | `@@||good.com^$important` | allow | 4     |
//!
//! Why this ladder: ABP's original rules for `$important` say an important
//! block wins over a regular allow, and an important allow wins over an
//! important block. Mapping that directly to DNR priority numbers makes
//! the semantics fall out of Chrome's matcher for free, with no need for
//! separate `allowAllRequests` actions or per-rule flags.

use crate::errors::ConversionError;
use crate::network::dnr::{DnrAction, DnrCondition, DnrRule, DomainType};
use crate::network::options::{self, NetworkOptions};
use crate::token::NetworkRule;

/// A single emitter result: either a rule (possibly with advisory
/// diagnostics) or no rule (with the diagnostics explaining why).
#[derive(Debug, Clone, Default)]
pub struct EmitOutcome {
    /// `Some` if a DNR rule was produced. `None` if the rule had to be
    /// dropped (the reason is in `diagnostics`) or is popup-only.
    pub rule: Option<DnrRule>,
    /// `Some` for `$popup` rules: the same condition, minus resource
    /// types, for the extension's popup closer to match against URLs
    /// opened in new tabs/windows. DNR can't tell a popup from a normal
    /// page load, so these must not become DNR rules on their own (that
    /// would also block the site when the user opens it directly). The
    /// `id` is a placeholder; the caller numbers popup rules separately.
    pub popup_rule: Option<DnrRule>,
    /// Everything that went sideways during conversion, with source line
    /// numbers attached. Includes both advisory warnings (rule still
    /// emitted) and fatal errors (rule dropped).
    pub diagnostics: Vec<Diagnostic>,
}

/// Line-attributed conversion problem.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Diagnostic {
    pub line_no: u32,
    pub error: ConversionError,
}

/// Convert one lexed network rule into a DNR rule. See module docs for the
/// full contract; in short:
///   - `is_exception` is `true` iff the lexer classified this as
///     `TokenKind::NetworkException` (i.e., the source had an `@@` prefix).
///   - `line_no` is attached to every diagnostic; passed through verbatim.
///   - `id` stamps the resulting rule. Caller is responsible for uniqueness.
pub fn emit_network(
    rule: &NetworkRule<'_>,
    is_exception: bool,
    line_no: u32,
    id: u32,
) -> EmitOutcome {
    let parsed = options::parse_options(rule.options);
    let mut diagnostics: Vec<Diagnostic> = parsed
        .errors
        .into_iter()
        .map(|error| Diagnostic { line_no, error })
        .collect();

    // Rule-fatal check 1: UnsupportedOption changes semantics. Emitting a
    // plain block rule when the source said `$csp=...` or `$redirect=...`
    // would silently produce the wrong behavior. Drop instead.
    if diagnostics
        .iter()
        .any(|d| matches!(d.error, ConversionError::UnsupportedOption(_)))
    {
        return EmitOutcome {
            rule: None,
            popup_rule: None,
            diagnostics,
        };
    }

    // Rule-fatal check 2: empty or whitespace-only pattern. A rule with no
    // URL pattern can't safely match anything; Chrome would reject it at
    // load time. Catch it here with a clear error.
    if rule.pattern.trim().is_empty() {
        diagnostics.push(Diagnostic {
            line_no,
            error: ConversionError::MalformedOption {
                name: "pattern".into(),
                reason: "empty URL pattern".into(),
            },
        });
        return EmitOutcome {
            rule: None,
            popup_rule: None,
            diagnostics,
        };
    }

    // Rule-fatal check 3: regex syntax Chrome's engine (RE2) doesn't have.
    if let Some(feature) = regex_body(rule.pattern).and_then(unsupported_regex) {
        diagnostics.push(Diagnostic {
            line_no,
            error: ConversionError::MalformedOption {
                name: "pattern".into(),
                reason: format!("regex {feature} is not supported by Chrome"),
            },
        });
        return EmitOutcome {
            rule: None,
            popup_rule: None,
            diagnostics,
        };
    }

    let (action, priority) = action_and_priority(is_exception, parsed.opts.important);
    let condition = build_condition(rule.pattern, &parsed.opts);

    // `$popup`: route to the popup list. Only when the author *also* named
    // resource types (`$popup,script`, `$popup,document`) does a DNR rule
    // remain, for those types alone.
    let popup_rule = parsed.opts.popup.then(|| DnrRule {
        id: 0,
        priority,
        action: action.clone(),
        condition: DnrCondition {
            resource_types: Vec::new(),
            excluded_resource_types: Vec::new(),
            ..condition.clone()
        },
    });
    let keep_network = !parsed.opts.popup || !condition.resource_types.is_empty();

    EmitOutcome {
        rule: keep_network.then_some(DnrRule {
            id,
            priority,
            action,
            condition,
        }),
        popup_rule,
        diagnostics,
    }
}

/// Priority ladder. See module docs' table.
fn action_and_priority(is_exception: bool, important: bool) -> (DnrAction, u32) {
    match (is_exception, important) {
        (false, false) => (DnrAction::Block, 1),
        (true, false) => (DnrAction::Allow, 2),
        (false, true) => (DnrAction::Block, 3),
        (true, true) => (DnrAction::Allow, 4),
    }
}

/// The regex inside an ABP `/…/` pattern, or `None` for ordinary patterns.
/// `/banner/*` is ordinary: only a pattern that also *ends* in `/` is a regex.
fn regex_body(pattern: &str) -> Option<&str> {
    pattern
        .strip_prefix('/')?
        .strip_suffix('/')
        .filter(|body| !body.is_empty())
}

/// Names the first construct RE2 can't express (look-around, backreference).
fn unsupported_regex(body: &str) -> Option<&'static str> {
    if ["(?=", "(?!", "(?<=", "(?<!"]
        .iter()
        .any(|s| body.contains(s))
    {
        return Some("look-around");
    }
    let mut chars = body.chars();
    while let Some(c) = chars.next() {
        if c == '\\' && matches!(chars.next(), Some('1'..='9')) {
            return Some("backreference");
        }
    }
    None
}

/// Translate the typed options bundle into a DNR condition. `/…/` patterns
/// become `regexFilter`; any other pattern is passed through verbatim — ABP's pattern grammar (`||`, `^`, `|`, `*`)
/// is a subset of what Chrome's `urlFilter` accepts.
fn build_condition(pattern: &str, opts: &NetworkOptions) -> DnrCondition {
    let regex = regex_body(pattern);
    DnrCondition {
        url_filter: regex.is_none().then(|| pattern.to_string()),
        regex_filter: regex.map(str::to_string),
        resource_types: opts
            .resource_types
            .iter()
            .copied()
            .map(Into::into)
            .collect(),
        excluded_resource_types: opts
            .excluded_resource_types
            .iter()
            .copied()
            .map(Into::into)
            .collect(),
        initiator_domains: opts.domains_include.clone(),
        excluded_initiator_domains: opts.domains_exclude.clone(),
        domain_type: opts.third_party.map(|tp| {
            if tp {
                DomainType::ThirdParty
            } else {
                DomainType::FirstParty
            }
        }),
        is_url_filter_case_sensitive: opts.match_case,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::network::dnr::ResourceTypeWire;

    fn net<'a>(pattern: &'a str, opts: &'a str) -> NetworkRule<'a> {
        NetworkRule {
            pattern,
            options: opts,
        }
    }

    fn unwrap_rule(out: EmitOutcome) -> DnrRule {
        assert!(
            out.diagnostics.is_empty(),
            "expected no diagnostics, got {:?}",
            out.diagnostics
        );
        out.rule.expect("expected a rule, got dropped")
    }

    #[test]
    fn plain_block_rule_has_priority_one() {
        let out = emit_network(&net("||ads.example.com^", ""), false, 10, 1);
        let r = unwrap_rule(out);
        assert_eq!(r.id, 1);
        assert_eq!(r.priority, 1);
        assert_eq!(r.action, DnrAction::Block);
        assert_eq!(
            r.condition.url_filter.as_deref(),
            Some("||ads.example.com^")
        );
    }

    #[test]
    fn exception_rule_has_priority_two_and_allow_action() {
        let out = emit_network(&net("||good.example.com^", ""), true, 12, 5);
        let r = unwrap_rule(out);
        assert_eq!(r.priority, 2);
        assert_eq!(r.action, DnrAction::Allow);
    }

    #[test]
    fn important_block_has_priority_three() {
        let out = emit_network(&net("||ads.example.com^", "important"), false, 1, 1);
        let r = unwrap_rule(out);
        assert_eq!(r.priority, 3);
        assert_eq!(r.action, DnrAction::Block);
    }

    #[test]
    fn important_allow_has_priority_four() {
        let out = emit_network(&net("||good.example.com^", "important"), true, 1, 1);
        let r = unwrap_rule(out);
        assert_eq!(r.priority, 4);
        assert_eq!(r.action, DnrAction::Allow);
    }

    #[test]
    fn resource_types_are_translated_to_wire() {
        let out = emit_network(&net("||x.com^", "script,image,~font"), false, 1, 1);
        let r = unwrap_rule(out);
        assert_eq!(
            r.condition.resource_types,
            vec![ResourceTypeWire::Script, ResourceTypeWire::Image]
        );
        assert_eq!(
            r.condition.excluded_resource_types,
            vec![ResourceTypeWire::Font]
        );
    }

    #[test]
    fn subdocument_maps_to_sub_frame_wire() {
        // End-to-end vocabulary check: ABP `subdocument` should emerge as
        // DNR `sub_frame`. If the From impl regresses, this catches it at
        // the integration point where it matters.
        let out = emit_network(&net("||x.com^", "subdocument"), false, 1, 1);
        let r = unwrap_rule(out);
        assert_eq!(r.condition.resource_types, vec![ResourceTypeWire::SubFrame]);
    }

    #[test]
    fn domain_list_maps_to_initiator_domains() {
        let out = emit_network(
            &net("||x.com^", "domain=foo.com|~bar.com|baz.com"),
            false,
            1,
            1,
        );
        let r = unwrap_rule(out);
        assert_eq!(r.condition.initiator_domains, vec!["foo.com", "baz.com"]);
        assert_eq!(r.condition.excluded_initiator_domains, vec!["bar.com"]);
    }

    #[test]
    fn third_party_becomes_domain_type() {
        let out = emit_network(&net("||x.com^", "third-party"), false, 1, 1);
        let r = unwrap_rule(out);
        assert_eq!(r.condition.domain_type, Some(DomainType::ThirdParty));

        let out = emit_network(&net("||x.com^", "first-party"), false, 1, 1);
        let r = unwrap_rule(out);
        assert_eq!(r.condition.domain_type, Some(DomainType::FirstParty));
    }

    #[test]
    fn match_case_flips_the_case_sensitive_flag() {
        let out = emit_network(&net("/Tracking/*", "match-case"), false, 1, 1);
        let r = unwrap_rule(out);
        assert!(r.condition.is_url_filter_case_sensitive);
    }

    #[test]
    fn unsupported_option_drops_the_rule() {
        // `$csp=` semantically changes what the rule *does* — silently
        // converting it to a block rule would be a correctness bug.
        // Drop with a diagnostic instead.
        let out = emit_network(&net("||x.com^", "csp=default-src 'self'"), false, 42, 1);
        assert!(out.rule.is_none(), "expected rule to be dropped");
        assert_eq!(out.diagnostics.len(), 1);
        assert_eq!(out.diagnostics[0].line_no, 42);
        assert_eq!(
            out.diagnostics[0].error,
            ConversionError::UnsupportedOption("csp".into())
        );
    }

    #[test]
    fn empty_pattern_drops_the_rule() {
        let out = emit_network(&net("   ", ""), false, 7, 1);
        assert!(out.rule.is_none());
        assert_eq!(out.diagnostics.len(), 1);
        match &out.diagnostics[0].error {
            ConversionError::MalformedOption { name, .. } => assert_eq!(name, "pattern"),
            other => panic!("expected MalformedOption, got {other:?}"),
        }
    }

    #[test]
    fn unknown_option_is_advisory_rule_still_emitted() {
        // `$xyzzy` is a typo, not a real option. The emitter can't know
        // what the user meant, but the pattern + other options are still
        // valid — emit the rule with a warning rather than drop it.
        let out = emit_network(&net("||x.com^", "xyzzy,script"), false, 3, 1);
        let r = out.rule.as_ref().expect("expected rule to be emitted");
        assert_eq!(r.condition.resource_types, vec![ResourceTypeWire::Script]);
        assert_eq!(out.diagnostics.len(), 1);
        assert_eq!(
            out.diagnostics[0].error,
            ConversionError::UnknownOption("xyzzy".into())
        );
    }

    #[test]
    fn diagnostics_carry_line_numbers() {
        // Line numbers are the whole point of tracking conversion errors
        // per-rule — users need to know which line in their filter list
        // had the problem. Pin this so a future refactor can't quietly
        // lose the attribution.
        let out = emit_network(&net("||x.com^", "xyzzy,zzz"), false, 137, 1);
        assert_eq!(out.diagnostics.len(), 2);
        assert!(out.diagnostics.iter().all(|d| d.line_no == 137));
    }

    #[test]
    fn slash_wrapped_pattern_becomes_regex_filter() {
        let r = unwrap_rule(emit_network(
            &net(r"/^https?:\/\/ad[0-9]+\./", "script"),
            false,
            1,
            1,
        ));
        assert_eq!(r.condition.url_filter, None);
        assert_eq!(
            r.condition.regex_filter.as_deref(),
            Some(r"^https?:\/\/ad[0-9]+\.")
        );
        // Not regexes: no closing slash.
        let r = unwrap_rule(emit_network(&net("/banner/*", ""), false, 1, 1));
        assert_eq!(r.condition.url_filter.as_deref(), Some("/banner/*"));
        assert_eq!(r.condition.regex_filter, None);
        // Popup rules carry the regex too.
        let p = emit_network(&net(r"/\.(club|top)\//", "popup"), false, 1, 1)
            .popup_rule
            .expect("popup rule");
        assert_eq!(p.condition.regex_filter.as_deref(), Some(r"\.(club|top)\/"));
    }

    #[test]
    fn regex_syntax_chrome_lacks_is_dropped_with_a_note() {
        for p in [r"/ad(?!min)/", r"/(a)\1/"] {
            let out = emit_network(&net(p, ""), false, 9, 1);
            assert!(out.rule.is_none(), "{p}");
            assert_eq!(out.diagnostics.len(), 1);
            assert_eq!(out.diagnostics[0].line_no, 9);
        }
        // An escaped backslash followed by a digit is not a backreference.
        assert!(emit_network(&net(r"/a\\1/", ""), false, 1, 1)
            .rule
            .is_some());
    }

    #[test]
    fn popup_alone_goes_only_to_the_popup_list() {
        // Shape: `||badpop.example^$popup` — the dominant pattern in
        // EasyList. No DNR rule (that would also block direct visits);
        // a popup rule with the same pattern and no resource types.
        let out = emit_network(&net("||badpop.example^", "popup"), false, 1, 42);
        assert!(out.diagnostics.is_empty());
        assert!(out.rule.is_none(), "popup-only rule must not reach DNR");
        let p = out.popup_rule.expect("popup rule");
        assert_eq!(p.action, DnrAction::Block);
        assert_eq!(p.priority, 1);
        assert_eq!(p.condition.url_filter.as_deref(), Some("||badpop.example^"));
        assert!(p.condition.resource_types.is_empty());
    }

    #[test]
    fn popup_with_third_party_and_domain_keeps_context() {
        // `$popup,third-party,domain=…` — third-party is judged against
        // the opener page, and domain= names the opener.
        let out = emit_network(
            &net(
                "||tracker.example^",
                "popup,third-party,domain=site.example",
            ),
            false,
            1,
            1,
        );
        let p = out.popup_rule.expect("popup rule");
        assert_eq!(p.condition.domain_type, Some(DomainType::ThirdParty));
        assert_eq!(p.condition.initiator_domains, vec!["site.example"]);
    }

    #[test]
    fn popup_exception_becomes_popup_allow() {
        let out = emit_network(&net("||ok.example^", "popup"), true, 1, 1);
        assert!(out.rule.is_none());
        let p = out.popup_rule.expect("popup rule");
        assert_eq!(p.action, DnrAction::Allow);
        assert_eq!(p.priority, 2);
    }

    #[test]
    fn popup_with_explicit_types_keeps_a_dnr_rule_for_those_types() {
        // `$popup,script`: block the script everywhere (DNR) *and* popups.
        let out = emit_network(&net("||x.com^", "popup,script"), false, 1, 1);
        let r = out.rule.expect("dnr rule");
        assert_eq!(r.condition.resource_types, vec![ResourceTypeWire::Script]);
        assert!(out.popup_rule.is_some());

        let out = emit_network(&net("||x.com^", "popup,document"), false, 1, 1);
        let r = out.rule.expect("dnr rule");
        assert_eq!(
            r.condition.resource_types,
            vec![ResourceTypeWire::MainFrame]
        );
        assert!(out.popup_rule.is_some());
    }

    #[test]
    fn non_popup_rules_have_no_popup_rule() {
        let out = emit_network(&net("||ads.example^", "script"), false, 1, 1);
        assert!(out.popup_rule.is_none());
    }

    #[test]
    fn realistic_easylist_shape_produces_expected_rule() {
        // Full integration at the emitter level. The input mimics a common
        // EasyList line. The assertion uses a snapshot over the whole
        // condition so we catch any cross-field regression.
        let out = emit_network(
            &net(
                "||tracker.com^",
                "third-party,script,domain=example.com|~safe.example.com",
            ),
            false,
            1,
            7,
        );
        let r = unwrap_rule(out);
        assert_eq!(r.id, 7);
        assert_eq!(r.priority, 1);
        assert_eq!(r.action, DnrAction::Block);
        let c = &r.condition;
        assert_eq!(c.url_filter.as_deref(), Some("||tracker.com^"));
        assert_eq!(c.resource_types, vec![ResourceTypeWire::Script]);
        assert!(c.excluded_resource_types.is_empty());
        assert_eq!(c.initiator_domains, vec!["example.com"]);
        assert_eq!(c.excluded_initiator_domains, vec!["safe.example.com"]);
        assert_eq!(c.domain_type, Some(DomainType::ThirdParty));
        assert!(!c.is_url_filter_case_sensitive);
    }
}
