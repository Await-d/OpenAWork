use super::{Capability, Distribution};
use strum::IntoEnumIterator;
#[test]
fn stock_allows_every_capability() {
    for capability in Capability::iter() {
        assert!(Distribution::STOCK.allows(capability), "{capability:?}");
    }
}
#[test]
fn a_distribution_withholds_exactly_what_it_names() {
    for withheld in Capability::iter() {
        let distribution = Distribution::withholding(&[withheld]);
        for capability in Capability::iter() {
            assert_eq!(
                capability != withheld,
                distribution.allows(capability),
                "{withheld:?} {capability:?}"
            );
        }
    }
}
#[test]
fn a_default_build_withholds_telemetry_and_error_reporting() {
    // 我们的 CLI 不向原厂端点上报遥测与崩溃：这是品牌方的**硬约束**，
    // 不是「默认关、可被配置打开」。`Distribution` 是编译期闸门，语义正合适。
    //
    // 这条测试取代了上游的 `a_default_build_is_stock`：后者断言
    // `current() == STOCK`，而我们的分发刻意不是 STOCK。
    let current = Distribution::current();
    assert!(!current.allows(Capability::Telemetry), "telemetry must be withheld");
    assert!(
        !current.allows(Capability::ErrorReporting),
        "error reporting must be withheld"
    );
    // 其余能力必须保持可用，否则会连带打断正常功能：
    // RemoteFetch 管 `/v1/models` 发现（自定义端点要用），
    // AccountLogin 管 auth.json / auth provider 命令。
    assert!(current.allows(Capability::RemoteFetch));
    assert!(current.allows(Capability::AccountLogin));
    assert!(current.allows(Capability::RemoteControl));
    assert!(
        !current.allows(Capability::Voice),
        "voice must be withheld: its default endpoint is the upstream STT service"
    );
}
#[test]
fn only_a_withheld_capability_that_a_surface_offers_has_a_refusal() {
    for capability in Capability::iter() {
        assert_eq!(
            None,
            Distribution::STOCK.refusal(capability),
            "{capability:?}"
        );
        let withheld = Distribution::withholding(&[capability]);
        assert_eq!(
            [
                Capability::AccountLogin,
                Capability::RemoteControl,
                Capability::Voice,
            ]
            .contains(&capability),
            withheld.refusal(capability).is_some(),
            "{capability:?}"
        );
    }
}
