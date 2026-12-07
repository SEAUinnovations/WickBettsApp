// The pump.fun bot's wallets.
//  - Bot wallet (real SOL): created in steps so the key can't go live unsaved
//    (name → save the key → type its last 6 characters), or imported.
//  - Security: authenticator-app codes (MFA) for every key action, and your
//    own wallet (Phantom / MetaMask / Solflare) linked by a signed message so
//    you can fund the bot from it.
//  - Paper wallet: name it and add fake SOL for demo trading.
import React, { useEffect, useState } from 'react';
import { Linking, Platform, Pressable, Share, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { Btn, Field, GREEN, ORANGE, s, type Api, type ConfirmTap, type Run } from './shared';
import { browserWallets, startWalletDiscovery, toBase64, type BrowserWallet } from './solanaWallets';

export async function copyText(text: string, title: string): Promise<'copied' | 'shared'> {
  const nav = (globalThis as { navigator?: { clipboard?: { writeText(t: string): Promise<void> } } }).navigator;
  if (Platform.OS === 'web' && nav?.clipboard) {
    await nav.clipboard.writeText(text);
    return 'copied';
  }
  await Share.share({ message: text, title });
  return 'shared';
}

export interface WalletInfo {
  walletLabel?: string | null;
  walletPending?: boolean;
  walletPendingPublicKey?: string | null;
  walletBackedUp?: boolean;
  mfaEnabled?: boolean;
  ownerWallet?: string | null;
  ownerWalletName?: string | null;
  fundUrl?: string | null;
}

const short = (a: string) => (a.length > 12 ? `${a.slice(0, 5)}…${a.slice(-5)}` : a);

/** Runs an action and keeps its error next to the buttons; asks for the MFA code when the server wants one. */
function useWalletAction(run: Run) {
  const [error, setError] = useState('');
  const [needsMfa, setNeedsMfa] = useState(false);
  const act = (key: string, fn: () => Promise<unknown>) =>
    run(key, async () => {
      setError('');
      try {
        await fn();
        setNeedsMfa(false);
      } catch (e) {
        const err = e as Error & { json?: { needsMfa?: boolean } };
        if (err.json?.needsMfa) setNeedsMfa(true);
        setError(err.message || 'Something went wrong');
        throw e;
      }
    });
  return { act, error, needsMfa, setError };
}

export function WalletPanel({ wallet, info = {}, balanceSol, rpc, api, run, busy, armed, confirmTap, compact }: {
  wallet: { connected: boolean; publicKey: string | null };
  info?: WalletInfo;
  balanceSol: number | null;
  rpc?: { host: string; custom: boolean };
  api: Api;
  run: Run;
  busy: string | null;
  armed: string | null;
  confirmTap: ConfirmTap;
  /** Smaller version for the LIVE switch's "fix it" area. */
  compact?: boolean;
}) {
  const colors = useColors();
  const { act, error, needsMfa } = useWalletAction(run);
  const [mode, setMode] = useState<'choose' | 'create' | 'import' | 'connect'>('choose');
  const [name, setName] = useState(info.walletLabel ?? '');
  const [secret, setSecret] = useState('');
  const [mfaCode, setMfaCode] = useState('');
  const [newKey, setNewKey] = useState<{ publicKey: string; secret: string } | null>(null);
  const [savedTick, setSavedTick] = useState(false);
  const [check, setCheck] = useState('');
  const [backup, setBackup] = useState<string | null>(null);
  const [backupCheck, setBackupCheck] = useState('');
  const [note, setNote] = useState('');
  const mfa = info.mfaEnabled ? { mfaCode } : {};
  const mfaField = info.mfaEnabled || needsMfa ? (
    <Field label="Authenticator code" hint="6 digits" numeric value={mfaCode} onChange={setMfaCode} placeholder="123456" />
  ) : null;

  // ── Not connected: choose, then step through create or import ──
  if (!wallet.connected) {
    const pending = newKey ?? (info.walletPending && info.walletPendingPublicKey ? { publicKey: info.walletPendingPublicKey, secret: '' } : null);
    return (
      <View style={[s.subCard, { borderColor: colors.border }]}>
        <Header icon="wallet-outline" title="Bot wallet (real SOL)" color={colors.primary} />
        {pending ? (
          <>
            <Step n={2} of={3} title="Save the key" />
            {pending.secret ? (
              <>
                <Text style={[s.small, { color: ORANGE }]}>This key controls the wallet. It's shown once. Anyone with it can spend the SOL; nobody can recover it for you.</Text>
                <Text style={[s.small, { color: colors.foreground, marginTop: 6, fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace' }]} selectable>{pending.secret}</Text>
                <View style={s.btnRow}>
                  <Btn label="Copy key" icon="copy-outline" onPress={() => void copyText(pending.secret, 'Bot wallet key').then((r) => setNote(r === 'copied' ? 'Key copied. Paste it into your password manager.' : ''))} />
                </View>
                <Text style={[s.small, { color: colors.mutedForeground }]}>Store it in a password manager, or import it into Phantom (Add wallet → Import private key) so you can always see and move the funds.</Text>
                <Check value={savedTick} onToggle={() => setSavedTick((v) => !v)} label="I saved the key somewhere safe" />
              </>
            ) : (
              <Text style={[s.small, { color: colors.mutedForeground }]}>A new wallet ({short(pending.publicKey)}) is waiting for its backup check. If you didn't save its key, cancel and create a new one.</Text>
            )}
            {savedTick || !pending.secret ? (
              <>
                <Step n={3} of={3} title="Prove you saved it" />
                <Field label="Last 6 characters of the key" value={check} onChange={setCheck} placeholder="e.g. 4fKq9Z" />
                <View style={s.btnRow}>
                  <Btn label={busy === 'wallet-confirm' ? 'Checking…' : 'Finish'} icon="checkmark-circle-outline" tone="go" disabled={busy !== null || check.trim().length !== 6}
                    onPress={() => void act('wallet-confirm', async () => {
                      await api('/cryptobot/wallet/create/confirm', 'POST', { check: check.trim() });
                      setNewKey(null);
                      setCheck('');
                      setSavedTick(false);
                    })} />
                  <Btn label="Cancel" onPress={() => void act('wallet-cancel', async () => { await api('/cryptobot/wallet/create/cancel', 'POST'); setNewKey(null); setMode('choose'); })} />
                </View>
              </>
            ) : null}
          </>
        ) : mode === 'choose' ? (
          <>
            {!compact ? (
              <Text style={[s.small, { color: colors.mutedForeground, marginTop: 4 }]}>
                Only needed for LIVE trading with real SOL. Paper trading uses the paper wallet below.
              </Text>
            ) : null}
            <View style={s.btnRow}>
              <Btn label="Connect my wallet" icon="link-outline" tone="go" onPress={() => setMode('connect')} />
              <Btn label="Create new wallet" icon="add-circle-outline" tone="go" onPress={() => setMode('create')} />
              <Btn label="Import a key" icon="key-outline" onPress={() => setMode('import')} />
            </View>
            {!compact ? (
              <Text style={[s.small, { color: colors.mutedForeground }]}>
                Connect = your Phantom / MetaMask / Solflare, to fund and own the bot. Automatic trading also needs a bot wallet the server can sign with: create one (recommended) or import a key.
              </Text>
            ) : null}
          </>
        ) : mode === 'connect' ? (
          <>
            <Step n={1} of={2} title="Connect your wallet" />
            <OwnerSection info={info} api={api} run={run} busy={busy} prominent />
            <Step n={2} of={2} title="Give the bot its own wallet" />
            <Text style={[s.small, { color: colors.mutedForeground }]}>Your wallet's key stays in your wallet, so the bot can't trade from it directly. Create a bot wallet and fund it from your connected wallet in one tap.</Text>
            <View style={s.btnRow}>
              <Btn label="Create bot wallet" icon="add-circle-outline" tone="go" onPress={() => setMode('create')} />
              <Btn label="Back" onPress={() => setMode('choose')} />
            </View>
          </>
        ) : mode === 'create' ? (
          <>
            <Step n={1} of={3} title="Name it" />
            <Field label="Wallet name" hint="optional" value={name} onChange={setName} placeholder="pump.fun bot" />
            {mfaField}
            <View style={s.btnRow}>
              <Btn label={busy === 'wallet-create' ? 'Creating…' : 'Create key'} icon="sparkles-outline" tone="go" disabled={busy !== null}
                onPress={() => void act('wallet-create', async () => {
                  const r = await api<{ publicKey: string; secret: string }>('/cryptobot/wallet/create', 'POST', { label: name, ...mfa });
                  setNewKey(r);
                })} />
              <Btn label="Back" onPress={() => setMode('choose')} />
            </View>
          </>
        ) : (
          <>
            <Text style={[s.small, { color: colors.mutedForeground }]}>
              Paste the private key of a wallet used only for the bot (Phantom: Settings → Manage accounts → Show private key). It's checked, encrypted and never shown again unless you back it up.
            </Text>
            <Field label="Wallet name" hint="optional" value={name} onChange={setName} placeholder="pump.fun bot" />
            <Field label="Private key" hint="base58 or [..] array" kind="password" value={secret} onChange={setSecret} />
            {mfaField}
            <View style={s.btnRow}>
              <Btn label={busy === 'wallet-import' ? 'Checking…' : 'Import wallet'} icon="download-outline" disabled={busy !== null || secret.trim().length < 40}
                onPress={() => void act('wallet-import', async () => { await api('/cryptobot/wallet', 'POST', { secret, label: name, ...mfa }); setSecret(''); setMode('choose'); })} />
              <Btn label="Back" onPress={() => setMode('choose')} />
            </View>
          </>
        )}
        {note ? <Text style={[s.small, { color: GREEN }]}>{note}</Text> : null}
        {error ? <Text style={[s.small, { color: colors.destructive, marginTop: 4 }]}>{error}</Text> : null}
        {!compact ? (
          <>
            {mode !== 'connect' ? <OwnerSection info={info} api={api} run={run} busy={busy} /> : null}
            <MfaSection info={info} api={api} run={run} busy={busy} />
          </>
        ) : null}
      </View>
    );
  }

  // ── Connected ──
  const addr = wallet.publicKey ?? '';
  const funded = (balanceSol ?? 0) > 0.02;
  return (
    <View style={[s.subCard, { borderColor: funded ? GREEN : ORANGE }]}>
      <View style={s.rowBetween}>
        <Header icon="wallet" title={info.walletLabel || 'Bot wallet (real SOL)'} color={funded ? GREEN : ORANGE} />
        <Text style={{ color: funded ? GREEN : ORANGE, fontFamily: 'Inter_700Bold' }}>{balanceSol === null ? '—' : `${balanceSol.toFixed(4)} SOL`}</Text>
      </View>
      <Text style={[s.small, { color: colors.foreground, marginTop: 4 }]} selectable numberOfLines={1}>{addr}</Text>
      <Text style={[s.small, { color: GREEN }]}>Connected. Paper trading doesn't use it; LIVE trades spend from it.</Text>
      {!info.walletBackedUp ? <Text style={[s.small, { color: ORANGE }]}>Key not backed up yet: back it up below so the SOL is never stuck.</Text> : null}
      {!funded ? <Text style={[s.small, { color: ORANGE }]}>Fund it with SOL (keep at least 0.05 SOL for fees).</Text> : null}
      <View style={s.btnRow}>
        <Btn label="Copy address" icon="copy-outline" onPress={() => void copyText(addr, 'Bot wallet address').then((r) => setNote(r === 'copied' ? 'Address copied' : ''))} />
        {info.fundUrl ? <Btn label="Fund from my wallet" icon="arrow-down-circle-outline" tone="go" onPress={() => void Linking.openURL(info.fundUrl!).catch(() => setNote('No Solana wallet app opened this link; send SOL to the address instead.'))} /> : null}
        <Btn label="Solscan" icon="open-outline" onPress={() => void Linking.openURL(`https://solscan.io/account/${addr}`)} />
      </View>
      {!compact ? (
        <>
          <Field label="Wallet name" value={name} onChange={setName} placeholder="pump.fun bot" />
          {name !== (info.walletLabel ?? '') ? (
            <View style={s.btnRow}>
              <Btn label="Save name" icon="save-outline" onPress={() => void act('wallet-name', () => api('/cryptobot/wallet/labels', 'PATCH', { walletLabel: name }))} />
            </View>
          ) : null}
          {mfaField}
          <View style={s.btnRow}>
            <Btn label={armed === 'wallet-backup' ? 'Tap again: show key' : 'Back up key'} icon="shield-checkmark-outline" disabled={busy !== null}
              onPress={() => confirmTap('wallet-backup', async () => {
                const r = await api<{ secret: string }>('/cryptobot/wallet/backup', 'POST', { confirm: 'BACKUP', ...mfa });
                setBackup(r.secret);
              })} />
            <Btn label={armed === 'wallet-del' ? 'Tap again to remove' : 'Remove wallet'} icon="trash-outline" tone="danger" disabled={busy !== null}
              onPress={() => confirmTap('wallet-del', () => api('/cryptobot/wallet', 'DELETE', { ...(backup ? { confirm: 'BACKED_UP' } : {}), ...mfa }))} />
          </View>
        </>
      ) : null}
      {backup ? (
        <View style={[s.subCard, { borderColor: ORANGE }]}>
          <Text style={[s.small, { color: ORANGE, fontFamily: 'Inter_700Bold' }]}>Backup key: anyone with this can spend the wallet</Text>
          <Text style={[s.small, { color: colors.foreground, marginTop: 4 }]} selectable>{backup}</Text>
          <View style={s.btnRow}>
            <Btn label="Copy key" icon="copy-outline" onPress={() => void copyText(backup, 'Bot wallet backup key').then((r) => setNote(r === 'copied' ? 'Key copied' : ''))} />
            <Btn label="Hide" icon="eye-off-outline" onPress={() => setBackup(null)} />
          </View>
          {!info.walletBackedUp ? (
            <>
              <Field label="Type the key's last 6 characters to mark it backed up" value={backupCheck} onChange={setBackupCheck} />
              <View style={s.btnRow}>
                <Btn label="Mark backed up" icon="checkmark" disabled={backupCheck.trim().length !== 6 || busy !== null}
                  onPress={() => void act('wallet-backup-ok', async () => { await api('/cryptobot/wallet/backup/confirm', 'POST', { check: backupCheck.trim() }); setBackupCheck(''); })} />
              </View>
            </>
          ) : null}
        </View>
      ) : null}
      {note ? <Text style={[s.small, { color: GREEN }]}>{note}</Text> : null}
      {error ? <Text style={[s.small, { color: colors.destructive, marginTop: 4 }]}>{error}</Text> : null}
      {rpc && !rpc.custom && !compact ? (
        <Text style={[s.small, { color: colors.mutedForeground }]}>RPC: {rpc.host} (public). Set SOLANA_RPC_URL to a paid endpoint before trading real SOL.</Text>
      ) : null}
      {!compact ? (
        <>
          <OwnerSection info={info} api={api} run={run} busy={busy} />
          <MfaSection info={info} api={api} run={run} busy={busy} />
        </>
      ) : null}
    </View>
  );
}

/** Your own wallet (Phantom / MetaMask / Solflare), linked by signing a message. */
function OwnerSection({ info, api, run, busy, prominent }: { info: WalletInfo; api: Api; run: Run; busy: string | null; prominent?: boolean }) {
  const colors = useColors();
  const { act, error } = useWalletAction(run);
  const [wallets, setWallets] = useState<BrowserWallet[]>([]);
  const [note, setNote] = useState('');
  useEffect(() => {
    startWalletDiscovery();
    const t = setTimeout(() => setWallets(browserWallets()), 400);
    return () => clearTimeout(t);
  }, []);
  const link = (w: BrowserWallet) =>
    act('owner-link', async () => {
      const address = await w.connect();
      const { message } = await api<{ message: string }>('/cryptobot/owner/challenge');
      const sig = await w.signMessage(address, message);
      await api('/cryptobot/owner', 'POST', { address, message, signature: toBase64(sig), name: w.name });
      setNote(`${w.name} connected`);
    });
  return (
    <View style={{ marginTop: prominent ? 4 : 10 }}>
      {!prominent ? <Text style={[s.fieldLabel, { color: colors.mutedForeground }]}>YOUR WALLET (PHANTOM / METAMASK / SOLFLARE)</Text> : null}
      {info.ownerWallet ? (
        <>
          <Text style={[s.small, { color: GREEN }]}>{info.ownerWalletName ?? 'Wallet'} connected: {short(info.ownerWallet)} (verified by signature)</Text>
          <View style={s.btnRow}>
            <Btn label="Disconnect" icon="unlink-outline" onPress={() => void act('owner-unlink', () => api('/cryptobot/owner', 'DELETE'))} />
          </View>
        </>
      ) : Platform.OS !== 'web' ? (
        <Text style={[s.small, { color: colors.mutedForeground }]}>Open wickbetts.com in a desktop browser with Phantom, MetaMask or Solflare to connect it. From your phone you can still fund the bot with "Fund from my wallet".</Text>
      ) : wallets.length ? (
        <>
          <Text style={[s.small, { color: colors.mutedForeground }]}>You'll sign a message to prove it's yours: no transaction, no fee, and your key never leaves your wallet.</Text>
          <View style={s.btnRow}>
            {wallets.map((w) => (
              <Btn key={w.name} label={busy === 'owner-link' ? 'Waiting for wallet…' : `Connect ${w.name}`} icon="link-outline" tone="go" disabled={busy !== null} onPress={() => void link(w)} />
            ))}
          </View>
        </>
      ) : (
        <View style={s.btnRow}>
          <Text style={[s.small, { color: colors.mutedForeground, flex: 1 }]}>No Solana wallet extension found in this browser.</Text>
          <Btn label="Get Phantom" icon="download-outline" onPress={() => void Linking.openURL('https://phantom.com/download')} />
          <Btn label="Look again" icon="refresh" onPress={() => setWallets(browserWallets())} />
        </View>
      )}
      {note ? <Text style={[s.small, { color: GREEN }]}>{note}</Text> : null}
      {error ? <Text style={[s.small, { color: colors.destructive, marginTop: 4 }]}>{error}</Text> : null}
    </View>
  );
}

/** Authenticator-app codes (MFA) for key actions. */
function MfaSection({ info, api, run, busy }: { info: WalletInfo; api: Api; run: Run; busy: string | null }) {
  const colors = useColors();
  const { act, error } = useWalletAction(run);
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [code, setCode] = useState('');
  const [note, setNote] = useState('');
  return (
    <View style={{ marginTop: 10 }}>
      <Text style={[s.fieldLabel, { color: colors.mutedForeground }]}>SECURITY · AUTHENTICATOR (MFA)</Text>
      {info.mfaEnabled ? (
        <>
          <Text style={[s.small, { color: GREEN }]}>On: creating, importing, backing up or removing the bot wallet needs a code from your authenticator app.</Text>
          <Field label="Code to turn it off" numeric value={code} onChange={setCode} />
          <View style={s.btnRow}>
            <Btn label="Turn off MFA" icon="close-circle-outline" tone="danger" disabled={busy !== null || code.length !== 6}
              onPress={() => void act('mfa-off', async () => { await api('/cryptobot/mfa/disable', 'POST', { mfaCode: code }); setCode(''); })} />
          </View>
        </>
      ) : setup ? (
        <>
          <Text style={[s.small, { color: colors.foreground }]}>1. Add this to Google Authenticator, 1Password or Authy:</Text>
          <View style={s.btnRow}>
            <Btn label="Open authenticator app" icon="open-outline" onPress={() => void Linking.openURL(setup.uri).catch(() => setNote('No authenticator app opened; enter the key by hand.'))} />
            <Btn label="Copy key" icon="copy-outline" onPress={() => void copyText(setup.secret, 'Authenticator key')} />
          </View>
          <Text style={[s.small, { color: colors.mutedForeground }]} selectable>Setup key: {setup.secret.replace(/(.{4})/g, '$1 ').trim()}</Text>
          <Text style={[s.small, { color: colors.foreground, marginTop: 6 }]}>2. Enter the 6-digit code it shows:</Text>
          <Field label="Code" numeric value={code} onChange={setCode} placeholder="123456" />
          <View style={s.btnRow}>
            <Btn label="Turn on MFA" icon="shield-checkmark-outline" tone="go" disabled={busy !== null || code.length !== 6}
              onPress={() => void act('mfa-on', async () => { await api('/cryptobot/mfa/enable', 'POST', { code }); setSetup(null); setCode(''); })} />
            <Btn label="Cancel" onPress={() => setSetup(null)} />
          </View>
        </>
      ) : (
        <>
          <Text style={[s.small, { color: colors.mutedForeground }]}>Recommended before funding: every key action will need a code from your phone.</Text>
          <View style={s.btnRow}>
            <Btn label="Set up authenticator" icon="phone-portrait-outline" disabled={busy !== null}
              onPress={() => void act('mfa-setup', async () => setSetup(await api<{ secret: string; uri: string }>('/cryptobot/mfa/setup', 'POST', {})))} />
          </View>
        </>
      )}
      {note ? <Text style={[s.small, { color: GREEN }]}>{note}</Text> : null}
      {error ? <Text style={[s.small, { color: colors.destructive, marginTop: 4 }]}>{error}</Text> : null}
    </View>
  );
}

/** The paper (demo) wallet: name it and add fake SOL. */
export function PaperWalletPanel({ label, balanceSol, startSol, api, run, busy }: { label: string | null; balanceSol: number; startSol: number; api: Api; run: Run; busy: string | null }) {
  const colors = useColors();
  const { act, error } = useWalletAction(run);
  const [name, setName] = useState(label ?? '');
  const [custom, setCustom] = useState('');
  return (
    <View style={[s.subCard, { borderColor: colors.primary }]}>
      <View style={s.rowBetween}>
        <Header icon="flask-outline" title={label || 'Paper wallet (fake SOL)'} color={colors.primary} />
        <Text style={{ color: colors.primary, fontFamily: 'Inter_700Bold' }}>{balanceSol.toFixed(3)} SOL</Text>
      </View>
      <Text style={[s.small, { color: colors.mutedForeground }]}>Demo money for paper trading on live pump.fun prices. Funded {startSol.toFixed(2)} SOL in total.</Text>
      <View style={s.btnRow}>
        {[5, 10, 50].map((n) => (
          <Btn key={n} label={`+${n} SOL`} icon="add" tone="go" disabled={busy !== null} onPress={() => void act(`paper-${n}`, () => api('/cryptobot/paper/topup', 'POST', { amountSol: n }))} />
        ))}
      </View>
      <View style={{ flexDirection: 'row', gap: 8, alignItems: 'flex-end' }}>
        <View style={{ flex: 1 }}>
          <Field label="Other amount" numeric value={custom} onChange={setCustom} placeholder="25" />
        </View>
        <View style={{ marginBottom: 10 }}>
          <Btn label="Add" icon="add-circle-outline" disabled={busy !== null || !(Number(custom) > 0)} onPress={() => void act('paper-custom', async () => { await api('/cryptobot/paper/topup', 'POST', { amountSol: Number(custom) }); setCustom(''); })} />
        </View>
      </View>
      <Field label="Paper wallet name" value={name} onChange={setName} placeholder="My demo wallet" />
      {name !== (label ?? '') ? (
        <View style={s.btnRow}>
          <Btn label="Save name" icon="save-outline" onPress={() => void act('paper-name', () => api('/cryptobot/wallet/labels', 'PATCH', { paperLabel: name }))} />
        </View>
      ) : null}
      {error ? <Text style={[s.small, { color: colors.destructive, marginTop: 4 }]}>{error}</Text> : null}
    </View>
  );
}

function Header({ icon, title, color }: { icon: React.ComponentProps<typeof Ionicons>['name']; title: string; color: string }) {
  const colors = useColors();
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 1 }}>
      <Ionicons name={icon} size={16} color={color} />
      <Text style={[s.small, { color: colors.foreground, fontFamily: 'Inter_700Bold' }]} numberOfLines={1}>{title}</Text>
    </View>
  );
}

function Step({ n, of, title }: { n: number; of: number; title: string }) {
  const colors = useColors();
  return (
    <Text style={[s.fieldLabel, { color: colors.primary, marginTop: 8 }]}>STEP {n} OF {of} · {title.toUpperCase()}</Text>
  );
}

function Check({ value, onToggle, label }: { value: boolean; onToggle: () => void; label: string }) {
  const colors = useColors();
  return (
    <Pressable onPress={onToggle} accessibilityRole="checkbox" accessibilityState={{ checked: value }} style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 8 }}>
      <Ionicons name={value ? 'checkbox' : 'square-outline'} size={18} color={colors.primary} />
      <Text style={[s.small, { color: colors.foreground }]}>{label}</Text>
    </Pressable>
  );
}
