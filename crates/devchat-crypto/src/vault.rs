use crate::CryptoError;
use std::sync::Arc;

/// Platform-independent secret protection trait so `devchat-store` can use
/// Windows DPAPI on desktop and Android Keystore / OS secure storage on mobile
/// without hardcoding platform-specific cryptography into persistence logic.
pub trait SecretVault: Send + Sync {
    fn backend_name(&self) -> &'static str;
    fn is_os_backed(&self) -> bool;
    fn protect(&self, plaintext: &[u8]) -> Result<Vec<u8>, CryptoError>;
    fn unprotect(&self, ciphertext: &[u8]) -> Result<Vec<u8>, CryptoError>;
}

#[cfg(windows)]
pub struct WindowsDpapiVault;

#[cfg(windows)]
impl SecretVault for WindowsDpapiVault {
    fn backend_name(&self) -> &'static str {
        "windows-dpapi"
    }

    fn is_os_backed(&self) -> bool {
        true
    }

    fn protect(&self, plaintext: &[u8]) -> Result<Vec<u8>, CryptoError> {
        crate::dpapi::protect_secret(plaintext)
    }

    fn unprotect(&self, ciphertext: &[u8]) -> Result<Vec<u8>, CryptoError> {
        crate::dpapi::unprotect_secret(ciphertext)
    }
}

#[cfg(not(windows))]
pub struct UnsupportedPlatformVault;

#[cfg(not(windows))]
impl SecretVault for UnsupportedPlatformVault {
    fn backend_name(&self) -> &'static str {
        "unsupported"
    }

    fn is_os_backed(&self) -> bool {
        false
    }

    fn protect(&self, _plaintext: &[u8]) -> Result<Vec<u8>, CryptoError> {
        Err(CryptoError::UnsupportedPlatform)
    }

    fn unprotect(&self, _ciphertext: &[u8]) -> Result<Vec<u8>, CryptoError> {
        Err(CryptoError::UnsupportedPlatform)
    }
}

/// Returns the default OS secret protection provider for the active target platform.
pub fn platform_default_vault() -> Arc<dyn SecretVault> {
    #[cfg(windows)]
    {
        Arc::new(WindowsDpapiVault)
    }
    #[cfg(not(windows))]
    {
        Arc::new(UnsupportedPlatformVault)
    }
}
