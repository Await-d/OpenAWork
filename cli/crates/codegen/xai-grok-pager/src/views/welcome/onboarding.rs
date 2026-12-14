//! First-run onboarding card: the three-way backend choice.
//!
//! Rendered inside the hero box's right column, replacing the menu rows while it is active, so
//! the logo, version badge and prompt keep their positions and the layout computation is
//! untouched. The card is deliberately compact: the right column is shared with the version
//! badge and the info slot, so every row has to earn its place.
//!
//! # Why three choices and not a wizard
//!
//! The two credential-bearing choices (`gateway`, `byok`) still need a base URL afterwards. That
//! second step is a separate input flow; this card only records *which* backend the user wants,
//! which is the decision that cannot be inferred from an empty config.

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::style::{Modifier, Style};
use ratatui::text::Span;
use ratatui::widgets::{Block, BorderType, Borders, Widget};

use crate::theme::Theme;

/// Rows the card occupies, border included.
///
/// The hero box sizes its right column from `menu_height`; passing this value while the card is
/// active gives it exactly the room it needs.
pub const ONBOARDING_HEIGHT: u16 = 9;

/// Which backend the user picked on the welcome screen.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OnboardingChoice {
    /// Team gateway: inference and session mirroring both go to the gateway.
    Gateway,
    /// Bring your own key: a user-supplied base URL and credential.
    Byok,
    /// Compiled-in endpoints, no configuration.
    Local,
}

impl OnboardingChoice {
    /// Display order, top to bottom.
    pub const ALL: [Self; 3] = [Self::Gateway, Self::Byok, Self::Local];

    pub fn label(self) -> &'static str {
        match self {
            Self::Gateway => "团队网关",
            Self::Byok => "自己的 API Key",
            Self::Local => "本地模式",
        }
    }

    /// One-line consequence, shown to the right of the label.
    pub fn hint(self) -> &'static str {
        match self {
            Self::Gateway => "推理与会话走网关",
            Self::Byok => "直连第三方，不经网关",
            Self::Local => "保持当前行为",
        }
    }

    /// The `[cli] mode` value this choice writes.
    pub fn mode_str(self) -> &'static str {
        match self {
            Self::Gateway => "gateway",
            Self::Byok => "byok",
            Self::Local => "local",
        }
    }

    /// Whether choosing this still needs a base URL before it can work.
    pub fn needs_credentials(self) -> bool {
        matches!(self, Self::Gateway | Self::Byok)
    }

    /// Resolve a list index to a choice. Out-of-range indexes clamp to the last entry rather
    /// than panicking: the index comes from key handling, and a stale index must never crash
    /// the first screen a new user sees.
    pub fn from_index(index: usize) -> Self {
        match Self::ALL.get(index) {
            Some(choice) => *choice,
            None => Self::Local,
        }
    }
}

/// Selection state for the card.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct OnboardingState {
    /// Index into [`OnboardingChoice::ALL`].
    pub selected: usize,
}

impl OnboardingState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn choice(&self) -> OnboardingChoice {
        OnboardingChoice::from_index(self.selected)
    }

    /// Move the highlight by one row, clamped (no wrap: the card is short and wrapping makes
    /// a single keypress look like it did nothing when it jumps past an entry).
    pub fn move_by(&mut self, delta: isize) {
        let last = OnboardingChoice::ALL.len().saturating_sub(1);
        let next = self.selected as isize + delta;
        self.selected = next.clamp(0, last as isize) as usize;
    }
}

/// Rows the card needs at the given width; `0` when the column is too narrow to draw it.
///
/// Callers add this to the menu height so the hero box reserves the right room. Returning `0`
/// keeps a very narrow terminal on the plain menu instead of painting a clipped card.
pub fn onboarding_rows(width: u16) -> u16 {
    if width < MIN_CARD_WIDTH {
        0
    } else {
        ONBOARDING_HEIGHT
    }
}

/// Narrowest column the card draws in.
const MIN_CARD_WIDTH: u16 = 28;

/// Paint the card and return one [`Rect`] per choice row, for click hit-testing.
pub fn render_onboarding(
    area: Rect,
    buf: &mut Buffer,
    theme: &Theme,
    selected: usize,
) -> Vec<Rect> {
    if area.width < MIN_CARD_WIDTH || area.height == 0 {
        return Vec::new();
    }

    let border_color = crate::render::color::blend_color(theme.bg_base, theme.accent_user, 0.55)
        .unwrap_or(theme.accent_user);
    Block::new()
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(Style::default().fg(border_color))
        .render(area, buf);

    // Border inset: one column on each side, one row top and bottom.
    let inner_x = area.x.saturating_add(2);
    let inner_width = area.width.saturating_sub(4);
    let mut y = area.y.saturating_add(1);
    let bottom = area.y.saturating_add(area.height).saturating_sub(1);

    // A plain function rather than a closure: a closure holding `&mut buf` would conflict with
    // the per-choice `buf.set_span` calls below (E0501).
    fn put_line(buf: &mut Buffer, x: u16, y: u16, width: u16, bottom: u16, span: Span<'static>) {
        if y < bottom {
            buf.set_span(x, y, &span, width);
        }
    }

    put_line(
        buf,
        inner_x,
        y,
        inner_width,
        bottom,
        Span::styled(
            "首次使用 · 选择连接方式",
            Style::default()
                .fg(theme.accent_user)
                .add_modifier(Modifier::BOLD),
        ),
    );
    y = y.saturating_add(1);
    put_line(
        buf,
        inner_x,
        y,
        inner_width,
        bottom,
        Span::styled("稍后可改 ~/.oaw/config.toml", theme.muted()),
    );
    y = y.saturating_add(1);

    let mut rects = Vec::with_capacity(OnboardingChoice::ALL.len());
    for (index, choice) in OnboardingChoice::ALL.iter().enumerate() {
        let is_selected = index == selected;
        let row = Rect {
            x: inner_x,
            y,
            width: inner_width,
            height: 1,
        };
        rects.push(row);

        if is_selected {
            // Highlight the whole inner row so the selection reads at a glance.
            let highlight = Style::default().bg(theme.bg_highlight);
            for x in inner_x..inner_x.saturating_add(inner_width) {
                if let Some(cell) = buf.cell_mut((x, y)) {
                    cell.set_style(highlight);
                }
            }
        }

        let marker = if is_selected { "▸ " } else { "  " };
        let label_style = if is_selected {
            Style::default()
                .fg(theme.text_primary)
                .add_modifier(Modifier::BOLD)
        } else {
            Style::default().fg(theme.text_primary)
        };
        let hint_style = if is_selected {
            Style::default().fg(theme.gray_bright)
        } else {
            theme.muted()
        };

        // `label  hint` on one row: the column is too short for a description line per choice.
        let label_text = format!("{marker}{}", choice.label());
        let label_width = unicode_width::UnicodeWidthStr::width(label_text.as_str()) as u16;
        buf.set_span(inner_x, y, &Span::styled(label_text, label_style), inner_width);
        let hint_x = inner_x.saturating_add(label_width).saturating_add(2);
        let hint_width = inner_x
            .saturating_add(inner_width)
            .saturating_sub(hint_x);
        if hint_width > 4 {
            buf.set_span(
                hint_x,
                y,
                &Span::styled(choice.hint(), hint_style),
                hint_width,
            );
        }
        y = y.saturating_add(1);
    }

    // Footer sits on the last inner row; a short column simply drops it.
    let footer = "↑↓ 切换　Enter 确认　Esc 稍后";
    put_line(
        buf,
        inner_x,
        y.min(bottom.saturating_sub(1)),
        inner_width,
        bottom,
        Span::styled(footer, theme.dim()),
    );

    rects
}

#[cfg(test)]
mod tests {
    use super::*;

    fn buffer(width: u16, height: u16) -> Buffer {
        Buffer::empty(Rect::new(0, 0, width, height))
    }

    fn text_of(buf: &Buffer, area: Rect) -> String {
        let mut out = String::new();
        for y in area.y..area.y.saturating_add(area.height) {
            for x in area.x..area.x.saturating_add(area.width) {
                out.push_str(buf.cell((x, y)).map(|c| c.symbol()).unwrap_or(" "));
            }
            out.push('\n');
        }
        out
    }

    /// Buffer text with every space removed.
    ///
    /// A wide (CJK) glyph occupies two cells and leaves the second one blank, so a raw
    /// substring search over [`text_of`] sees `首 次 使 用` and never matches `首次使用`.
    /// Squeezing both sides makes the assertion about content, not cell packing.
    fn squeezed(text: &str) -> String {
        text.chars().filter(|c| !c.is_whitespace()).collect()
    }

    #[test]
    fn card_paints_all_three_choices() {
        let area = Rect::new(0, 0, 60, ONBOARDING_HEIGHT);
        let mut buf = buffer(60, ONBOARDING_HEIGHT);
        let rects = render_onboarding(area, &mut buf, &Theme::tokyonight(), 0);
        let painted = text_of(&buf, area);

        assert_eq!(rects.len(), 3, "one hit-test rect per choice");
        let flat = squeezed(&painted);
        for choice in OnboardingChoice::ALL {
            assert!(
                flat.contains(&squeezed(choice.label())),
                "{} must be painted, got:\n{painted}",
                choice.label()
            );
        }
        assert!(flat.contains(&squeezed("首次使用")));
        assert!(flat.contains("Esc"));
    }

    #[test]
    fn selection_highlight_follows_the_index() {
        let area = Rect::new(0, 0, 60, ONBOARDING_HEIGHT);
        let mut buf = buffer(60, ONBOARDING_HEIGHT);
        render_onboarding(area, &mut buf, &Theme::tokyonight(), 2);
        let painted = text_of(&buf, area);
        // Only the selected row carries the pointer glyph.
        assert_eq!(painted.matches('▸').count(), 1, "exactly one selection marker");
        let local_row = painted
            .lines()
            .map(squeezed)
            .find(|line| line.contains(&squeezed(OnboardingChoice::Local.label())))
            .expect("local row painted");
        assert!(
            local_row.contains('▸'),
            "the selected row is Local, got:\n{painted}"
        );
    }

    #[test]
    fn narrow_columns_paint_nothing() {
        let area = Rect::new(0, 0, MIN_CARD_WIDTH - 1, ONBOARDING_HEIGHT);
        let mut buf = buffer(MIN_CARD_WIDTH - 1, ONBOARDING_HEIGHT);
        let rects = render_onboarding(area, &mut buf, &Theme::tokyonight(), 0);
        assert!(rects.is_empty(), "too-narrow columns must not paint");
        assert_eq!(onboarding_rows(MIN_CARD_WIDTH - 1), 0);
    }

    #[test]
    fn rows_are_reserved_only_when_the_card_fits() {
        assert_eq!(onboarding_rows(MIN_CARD_WIDTH), ONBOARDING_HEIGHT);
        assert_eq!(onboarding_rows(120), ONBOARDING_HEIGHT);
    }

    #[test]
    fn move_by_clamps_instead_of_wrapping() {
        let mut state = OnboardingState::new();
        assert_eq!(state.choice(), OnboardingChoice::Gateway);

        state.move_by(-1);
        assert_eq!(state.selected, 0, "cannot move above the first row");

        state.move_by(1);
        assert_eq!(state.choice(), OnboardingChoice::Byok);
        state.move_by(1);
        assert_eq!(state.choice(), OnboardingChoice::Local);
        state.move_by(1);
        assert_eq!(state.selected, 2, "cannot move past the last row");
    }

    #[test]
    fn out_of_range_index_clamps_to_local() {
        assert_eq!(
            OnboardingChoice::from_index(usize::MAX),
            OnboardingChoice::Local
        );
    }

    #[test]
    fn mode_strings_match_the_config_contract() {
        // These are the exact literals `gateway_mode::CliMode::parse` accepts; a drift here
        // would write a config the CLI then rejects at startup.
        assert_eq!(OnboardingChoice::Gateway.mode_str(), "gateway");
        assert_eq!(OnboardingChoice::Byok.mode_str(), "byok");
        assert_eq!(OnboardingChoice::Local.mode_str(), "local");
    }

    #[test]
    fn only_credential_choices_need_more_input() {
        assert!(OnboardingChoice::Gateway.needs_credentials());
        assert!(OnboardingChoice::Byok.needs_credentials());
        assert!(!OnboardingChoice::Local.needs_credentials());
    }
}
