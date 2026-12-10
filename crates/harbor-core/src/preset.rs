use harbor_protocol::AgentPreset;

/// Built-in TUI agent harness presets supported out of the box.
pub fn builtin_presets() -> Vec<AgentPreset> {
    crate::adapter::builtin_adapters()
        .into_iter()
        .map(|adapter| adapter.to_preset())
        .collect()
}
