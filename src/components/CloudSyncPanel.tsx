import { invoke } from "@tauri-apps/api/core";
import type { Session } from "@supabase/supabase-js";
import { CloudDownload } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { canRestoreRemote, createCloudClient, decideSync, ensureDevice, isFreshLocalVault, isSupabaseConfigured, readSyncMetadata, writeSyncMetadata, type RemoteVaultRecord } from "../sync/cloudSync";
import type { VaultData } from "../domain/types";
import { Dialog } from "./ui/Modal";

export function CloudSyncPanel({ isNative, onBusyChange, onVaultRestored }: { isNative: boolean; onBusyChange?: (busy: boolean) => void; onVaultRestored: (vault: VaultData) => void }) {
  const client = useMemo(() => {
    const started = performance.now();
    try {
      const next = createCloudClient();
      console.info(`[aos-settings] createCloudClient ${(performance.now() - started).toFixed(1)}ms`);
      return next;
    } catch {
      console.info(`[aos-settings] createCloudClient failed ${(performance.now() - started).toFixed(1)}ms`);
      return null;
    }
  }, []);
  const [session, setSession] = useState<Session | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [vaultPassword, setVaultPassword] = useState("");
  const [syncStatus, setSyncStatus] = useState("Not synced yet");
  const [message, setMessage] = useState("");
  const [working, setWorking] = useState(false);
  const [confirmRemoteRestore, setConfirmRemoteRestore] = useState(false);

  useEffect(() => {
    onBusyChange?.(working);
    return () => onBusyChange?.(false);
  }, [onBusyChange, working]);

  useEffect(() => {
    if (!client) return;
    let active = true;
    const sessionStarted = performance.now();
    client.auth.getSession()
      .then(({ data, error }) => {
        console.info(`[aos-settings] getSession ${(performance.now() - sessionStarted).toFixed(1)}ms`);
        if (error) throw error;
        if (active) setSession(data.session);
      })
      .catch(() => {
        if (active) {
          setSession(null);
          setMessage("Cloud session is unavailable. Your local vault remains available offline.");
        }
      });
    const { data } = client.auth.onAuthStateChange((_event, nextSession) => setSession(nextSession));
    return () => { active = false; data.subscription.unsubscribe(); };
  }, [client]);

  async function connect(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!client) return;
    setWorking(true); setMessage("");
    try {
      const { error } = await client.auth.signInWithPassword({ email, password });
      if (error) setMessage("Cloud sign-in was not accepted. Check the cloud email and password, then try again.");
      else setMessage("Cloud identity connected. Unlocking the local vault remains separate.");
    } catch {
      setMessage("Cloud sign-in is unavailable. Your local vault remains available offline.");
    } finally {
      setPassword(""); setWorking(false);
    }
  }

  async function signOut() {
    if (!client) return;
    setWorking(true); setMessage("");
    try {
      const { error } = await client.auth.signOut();
      if (error) throw error;
      setVaultPassword(""); setSyncStatus("Not synced yet");
      setMessage("Cloud identity signed out. Your local vault remains available.");
    } catch {
      setMessage("Cloud sign-out could not be completed. Your local vault remains available.");
    } finally {
      setWorking(false);
    }
  }

  async function applyRemoteVault(remote: RemoteVaultRecord) {
    if (!vaultPassword) {
      setSyncStatus("Sync error");
      setMessage("Enter the local vault password to validate and apply the remote encrypted vault.");
      return;
    }
    try {
      const vault = await invoke<VaultData>("import_sync_payload", { payload: remote.encrypted_payload, password: vaultPassword });
      onVaultRestored(vault);
      writeSyncMetadata(session!.user.id, { remoteRevision: remote.revision, localChanges: false });
      setSyncStatus("Synced");
      setMessage("Remote encrypted vault validated and applied locally.");
    } finally {
      setVaultPassword("");
    }
  }

  async function syncNow() {
    if (!client || !session || !isNative) return;
    setWorking(true); setMessage(""); setSyncStatus("Syncing");
    try {
      const deviceId = await ensureDevice(client, session);
      const { data: remote, error: readError } = await client
        .from("vault_sync")
        .select("encrypted_payload, revision")
        .eq("owner_id", session.user.id)
        .maybeSingle<RemoteVaultRecord>();
      if (readError) throw readError;
      const metadata = readSyncMetadata(session.user.id);
      const syncMetadata = isFreshLocalVault() ? { ...metadata, localChanges: false } : metadata;
      if (!remote && !syncMetadata.localChanges) { setSyncStatus("Not synced yet"); setMessage("Add or edit a local account before the first encrypted sync."); return; }
      const decision = decideSync(syncMetadata, remote);
      if (decision === "up-to-date") { setSyncStatus("Synced"); setMessage("No local changes to upload."); return; }
      if (decision === "conflict") { setSyncStatus("Conflict"); setMessage("A newer encrypted vault exists remotely while this device also has local changes. Neither copy was changed."); return; }
      if (decision === "download") {
        await applyRemoteVault(remote!); return;
      }
      const payload = await invoke<string>("export_sync_payload");
      const { data: writeResult, error: writeError } = await client.rpc("write_vault_sync", {
        expected_revision: metadata.remoteRevision,
        payload,
        device_id: deviceId,
      }).single<{ status: string; revision: number }>();
      if (writeError) throw writeError;
      if (writeResult.status !== "synced") { setSyncStatus("Conflict"); setMessage("The remote revision changed during sync. Neither local vault nor remote payload was overwritten."); return; }
      writeSyncMetadata(session.user.id, { remoteRevision: writeResult.revision, localChanges: false });
      setSyncStatus("Synced"); setMessage("Encrypted vault payload synced. Cloud storage received no plaintext vault data.");
    } catch {
      setSyncStatus("Sync error"); setMessage("Sync failed safely. The local vault and remote encrypted payload were not overwritten.");
    } finally { setWorking(false); }
  }

  async function restoreRemoteVault() {
    if (!client || !session || !isNative) return;
    setWorking(true); setMessage("");
    try {
      const { data: remote, error } = await client
        .from("vault_sync")
        .select("encrypted_payload, revision")
        .eq("owner_id", session.user.id)
        .maybeSingle<RemoteVaultRecord>();
      if (error) throw error;
      if (!remote) { setSyncStatus("Sync error"); setMessage("No encrypted remote vault is available to restore."); return; }
      const metadata = readSyncMetadata(session.user.id);
      const restoreMetadata = isFreshLocalVault() ? { ...metadata, localChanges: false } : metadata;
      if (restoreMetadata.localChanges) { setSyncStatus("Conflict"); setMessage("Local changes are waiting to sync, so the remote vault was not applied."); return; }
      if (!canRestoreRemote(restoreMetadata, remote.revision)) { setSyncStatus("Sync error"); setMessage("The remote vault is older than this device's recorded revision, so it was not applied."); return; }
      await applyRemoteVault(remote);
    } catch {
      setSyncStatus("Sync error"); setMessage("Remote vault restore failed validation. The local vault was not changed.");
    } finally {
      setWorking(false);
      setConfirmRemoteRestore(false);
    }
  }

  function requestRemoteRestore() {
    setMessage("");
    if (!vaultPassword) {
      setSyncStatus("Sync error");
      setMessage("Enter the local vault password before restoring a remote encrypted vault.");
      return;
    }
    setConfirmRemoteRestore(true);
  }

  function cancelRemoteRestore() {
    if (working) return;
    setConfirmRemoteRestore(false);
    setVaultPassword("");
  }

  if (!isSupabaseConfigured() || !client) return <div className="settings-card"><h3>Account OS Cloud</h3><p>{isSupabaseConfigured() ? "Cloud is unavailable. Check the optional local configuration and connection." : <>Not connected. Add a Supabase project URL and publishable key to an untracked <code>.env.local</code> file to enable optional ciphertext-only sync.</>}</p><p className="selected-file">Your local vault remains fully available offline.</p></div>;

  return (
    <>
      <div className="settings-card">
        <h3>Account OS Cloud</h3>
        <p>Cloud account: <strong>{session ? "Connected" : "Not connected"}</strong></p>
        {session && <p>Sync status: <strong>{syncStatus}</strong></p>}
        {!session ? (
          <form onSubmit={connect}>
            <label className="field-label" htmlFor="cloud-email">Cloud email<input autoComplete="email" id="cloud-email" name="cloudEmail" onChange={(event) => setEmail(event.target.value)} required spellCheck="false" type="email" value={email} /></label>
            <label className="field-label" htmlFor="cloud-password">Cloud password<input autoComplete="current-password" id="cloud-password" name="cloudPassword" onChange={(event) => setPassword(event.target.value)} required spellCheck="false" type="password" value={password} /></label>
            <button className="unlock-submit" disabled={working} type="submit">{working ? "Connecting…" : "Connect cloud identity"}</button>
          </form>
        ) : (
          <>
            <p>Device: {navigator.platform || "Desktop"}</p>
            <label className="field-label" htmlFor="cloud-vault-password">Local vault password (required to restore an encrypted remote vault)<input autoComplete="current-password" id="cloud-vault-password" name="cloudVaultPassword" onChange={(event) => setVaultPassword(event.target.value)} spellCheck="false" type="password" value={vaultPassword} /></label>
            <div className="settings-actions">
              <button className="add-account-button" disabled={working || !isNative} onClick={() => void syncNow()} type="button">{working ? "Syncing…" : "Sync now"}</button>
              <button className="secondary-button" disabled={working || !isNative} onClick={requestRemoteRestore} type="button">Restore remote vault</button>
              <button className="secondary-button" disabled={working} onClick={() => void signOut()} type="button">Sign out cloud identity</button>
            </div>
          </>
        )}
        {message && <p className="backup-status" role="status">{message}</p>}
      </div>

      {confirmRemoteRestore && (
        <Dialog className="confirm-dialog" labelledBy="confirm-remote-restore-title" onRequestClose={cancelRemoteRestore}>
          <div className="confirm-icon warning" aria-hidden="true"><CloudDownload size={22} /></div>
          <h2 id="confirm-remote-restore-title">Restore the remote encrypted vault?</h2>
          <p>After password and revision validation, the remote vault will replace this local vault. Local changes prevent this operation.</p>
          <footer className="dialog-actions">
            <button className="secondary-button" data-autofocus disabled={working} onClick={cancelRemoteRestore} type="button">Cancel</button>
            <button className="primary-button" disabled={working} onClick={() => void restoreRemoteVault()} type="button">{working ? "Restoring…" : "Restore remote vault"}</button>
          </footer>
        </Dialog>
      )}
    </>
  );
}
