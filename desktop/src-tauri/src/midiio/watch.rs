//! Hot-plug by polling. Pure.
//!
//! midir has no hot-plug notification on any platform (no WinMM callback,
//! CoreMIDI clients created without a notify block, ALSA's announce port not
//! used), so the watcher lists ports once a second and compares the list with
//! the previous one. The page owns what happens next: it reconciles saved
//! devices with the new list and opens what it wants.

use super::wire::PortList;

#[derive(Debug, Default, PartialEq, Eq)]
pub struct PortDiff {
    /// Anything differs: a port came, went, or was renamed.
    pub changed: bool,
    pub removed_inputs: Vec<String>,
    pub removed_outputs: Vec<String>,
}

/// What changed from `prev` to `next`. A port is the same port when its id
/// is; a renamed port (same id, new name) is a change but not a removal.
pub fn diff(prev: &PortList, next: &PortList) -> PortDiff {
    let removed_inputs = prev
        .inputs
        .iter()
        .filter(|p| !next.has_input(&p.id))
        .map(|p| p.id.clone())
        .collect();
    let removed_outputs = prev
        .outputs
        .iter()
        .filter(|p| !next.has_output(&p.id))
        .map(|p| p.id.clone())
        .collect();
    PortDiff {
        changed: prev != next,
        removed_inputs,
        removed_outputs,
    }
}

#[cfg(test)]
mod tests {
    use super::super::wire::PortInfo;
    use super::*;

    fn port(id: &str, name: &str) -> PortInfo {
        PortInfo {
            id: id.into(),
            name: name.into(),
        }
    }

    fn list(inputs: &[(&str, &str)], outputs: &[(&str, &str)]) -> PortList {
        PortList {
            inputs: inputs.iter().map(|(i, n)| port(i, n)).collect(),
            outputs: outputs.iter().map(|(i, n)| port(i, n)).collect(),
        }
    }

    #[test]
    fn nothing_changed() {
        let a = list(&[("1", "nano")], &[("o1", "nano")]);
        assert_eq!(diff(&a, &a.clone()), PortDiff::default());
    }

    #[test]
    fn added() {
        let a = list(&[("1", "nano")], &[]);
        let b = list(&[("1", "nano"), ("2", "Launch")], &[]);
        let d = diff(&a, &b);
        assert!(d.changed && d.removed_inputs.is_empty());
    }

    #[test]
    fn removed_inputs_and_outputs() {
        let a = list(&[("1", "nano"), ("2", "Launch")], &[("o1", "nano")]);
        let b = list(&[("2", "Launch")], &[]);
        let d = diff(&a, &b);
        assert!(d.changed);
        assert_eq!(d.removed_inputs, vec!["1".to_string()]);
        assert_eq!(d.removed_outputs, vec!["o1".to_string()]);
    }

    #[test]
    fn renamed_is_a_change_not_a_removal() {
        let a = list(&[("1", "nano")], &[]);
        let b = list(&[("1", "2- nano")], &[]);
        let d = diff(&a, &b);
        assert!(d.changed && d.removed_inputs.is_empty());
    }

    #[test]
    fn same_name_different_id_is_a_removal_and_an_addition() {
        // ALSA renumbers on replug: the old connection is gone.
        let a = list(&[("20:0", "nano")], &[]);
        let b = list(&[("24:0", "nano")], &[]);
        let d = diff(&a, &b);
        assert!(d.changed);
        assert_eq!(d.removed_inputs, vec!["20:0".to_string()]);
    }

    #[test]
    fn order_alone_is_a_change() {
        let a = list(&[("1", "a"), ("2", "b")], &[]);
        let b = list(&[("2", "b"), ("1", "a")], &[]);
        assert!(diff(&a, &b).changed);
    }
}
