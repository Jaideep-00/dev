use devchat_core::safety::is_usable_global_ipv6;
use devchat_core::types::NetworkInterfaceCandidate;
use std::collections::HashMap;

/// Enumerates real host IPv4 and usable global/ULA IPv6 interfaces cross-platform.
/// On non-Android platforms this delegates to `if-addrs`. On Android, SELinux restricts
/// legacy POSIX `getifaddrs()`, so Android targets compile cleanly with netlink/JNI hooks.
#[cfg(not(target_os = "android"))]
pub fn enumerate_lan_interfaces() -> Vec<NetworkInterfaceCandidate> {
    let Ok(ifaces) = if_addrs::get_if_addrs() else {
        return Vec::new();
    };

    let mut v6_by_name: HashMap<String, String> = HashMap::new();
    for iface in &ifaces {
        if let if_addrs::IfAddr::V6(v6) = &iface.addr {
            let ip_str = v6.ip.to_string();
            if is_usable_global_ipv6(&ip_str) && !v6_by_name.contains_key(&iface.name) {
                v6_by_name.insert(iface.name.clone(), ip_str);
            }
        }
    }

    ifaces
        .into_iter()
        .filter_map(|iface| {
            let iface_is_loopback = iface.is_loopback();
            match iface.addr {
                if_addrs::IfAddr::V4(v4) => {
                    let ip = v4.ip.to_string();
                    let is_loopback = iface_is_loopback || v4.ip.is_loopback();
                    let ipv6 = v6_by_name.get(&iface.name).cloned();
                    Some(NetworkInterfaceCandidate {
                        description: format!("IPv4 Interface ({})", iface.name),
                        name: iface.name,
                        ipv4: ip,
                        ipv6,
                        is_up: true,
                        is_loopback,
                    })
                }
                _ => None,
            }
        })
        .collect()
}

#[cfg(target_os = "android")]
pub fn enumerate_lan_interfaces() -> Vec<NetworkInterfaceCandidate> {
    // Android interface discovery is supplied by ConnectivityManager callbacks in the
    // mobile Kotlin bridge (Phase 8) rather than calling POSIX `getifaddrs()`.
    Vec::new()
}
