#[cfg(all(not(xark), not(xark_client)))]
mod authority;
mod lock;
mod release;
mod state;

#[cfg(all(not(xark), not(xark_client)))]
pub use authority::vault_authority;
pub use lock::{Lock, LockPrivateInputs, LockPublicInputs, LOCK_TOKEN_INPUTS};
pub use release::{Release, ReleasePrivateInputs, ReleasePublicInputs};
pub use state::VaultTerms;

#[cfg(all(not(xark), not(xark_client)))]
pub use lock::{LockClient, LockPrivateInputsClient, LockPublicInputsClient};
#[cfg(all(not(xark), not(xark_client)))]
pub use release::{ReleaseClient, ReleasePrivateInputsClient, ReleasePublicInputsClient};
