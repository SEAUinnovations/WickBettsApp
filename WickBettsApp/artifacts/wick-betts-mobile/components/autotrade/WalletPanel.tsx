// The pump.fun bot's wallet, made easy: one tap creates a fresh Solana
// wallet just for the bot (key stays encrypted on the server), then you fund
// its address. Back up the key once so the SOL is never stuck. Importing an
// existing key is still there for people who want it.
import React, { useState } from 'react';
import { Linking, Platform, Share, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { Btn, Field, GREEN, ORANGE, s, type Api, type ConfirmTap, type Run } from './shared';

export async function copyText(text: string, title: string): Promise<'copied' | 'shared'> {
  const nav = (globalThis as { navigator?: { clipboard?: { writeText(t: string): Promise<void> } } }).navigator;
  if (Platform.OS === 'web' && nav?.clipboard) {
    await nav.clipboard.writeText(text);
    return 'copied';
  }
  await Share.share({ message: text, title });
  return 'shared';
}

export function WalletPanel({ wallet, balanceSol, rpc, api, run, busy, armed, confirmTap, compact }: {
  wallet: { connected: boolean; publicKey: string | null };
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
  const [showImport, setShowImport] = useState(false);
  const [secret, setSecret] = useState('');
  const [backup, setBackup] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [walletError, setWalletError] = useState('');

  /** Runs a wallet action and shows any failure right here, not at the top of the screen. */
  const act = (key: string, fn: () => Promise<unknown>) =>
    run(key, async () => {
      setWalletError('');
      try {
        await fn();
      } catch (e) {
        setWalletError(e instanceof Error ? e.message : 'Something went wrong');
        throw e;
      }
    });

  if (!wallet.connected) {
    return (
      <View style={[s.subCard, { borderColor: colors.border }]}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <Ionicons name="wallet-outline" size={16} color={colors.primary} />
          <Text style={[s.small, { color: colors.foreground, fontFamily: 'Inter_700Bold' }]}>Bot wallet</Text>
        </View>
        {!compact ? (
          <Text style={[s.small, { color: colors.mutedForeground, marginTop: 4 }]}>
            One tap makes a new Solana wallet just for the bot. You fund its address with the SOL it may trade; nothing else of yours is touched. Paper trading doesn't need it.
          </Text>
        ) : null}
        <View style={s.btnRow}>
          <Btn
            label={busy === 'wallet-create' ? 'Creating…' : 'Create bot wallet'}
            icon="add-circle-outline"
            tone="go"
            disabled={busy !== null}
            onPress={() => void act('wallet-create', () => api('/cryptobot/wallet/create', 'POST'))}
          />
          {!compact ? <Btn label={showImport ? 'Hide import' : 'Use my own key'} icon="key-outline" onPress={() => setShowImport((v) => !v)} /> : null}
        </View>
        {walletError ? <Text style={[s.small, { color: colors.destructive, marginTop: 4 }]}>{walletError}</Text> : null}
        {showImport ? (
          <>
            <Text style={[s.small, { color: colors.mutedForeground }]}>
              Paste the private key of a wallet used only for the bot (Phantom: Settings → Manage accounts → Show private key). It's checked, encrypted and never shown in the app again.
            </Text>
            <Field label="Private key" hint="base58 or [..] array" value={secret} secure onChange={setSecret} />
            <View style={s.btnRow}>
              <Btn label={busy === 'wallet-import' ? 'Checking…' : 'Import wallet'} icon="download-outline" disabled={busy !== null || secret.trim().length < 40}
                onPress={() => void act('wallet-import', async () => { await api('/cryptobot/wallet', 'POST', { secret }); setSecret(''); setShowImport(false); })} />
            </View>
          </>
        ) : null}
      </View>
    );
  }

  const addr = wallet.publicKey ?? '';
  const funded = (balanceSol ?? 0) > 0.02;
  return (
    <View style={[s.subCard, { borderColor: funded ? GREEN : ORANGE }]}>
      <View style={s.rowBetween}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <Ionicons name="wallet" size={16} color={funded ? GREEN : ORANGE} />
          <Text style={[s.small, { color: colors.foreground, fontFamily: 'Inter_700Bold' }]}>Bot wallet</Text>
        </View>
        <Text style={{ color: funded ? GREEN : ORANGE, fontFamily: 'Inter_700Bold' }}>{balanceSol === null ? '—' : `${balanceSol.toFixed(4)} SOL`}</Text>
      </View>
      <Text style={[s.small, { color: colors.foreground, marginTop: 4 }]} selectable numberOfLines={1}>{addr}</Text>
      <Text style={[s.small, { color: GREEN }]}>Wallet connected. Paper trading doesn't use it; LIVE trades spend from it.</Text>
      {!funded ? <Text style={[s.small, { color: ORANGE }]}>Send SOL to this address to fund it (keep at least 0.05 SOL for fees).</Text> : null}
      <View style={s.btnRow}>
        <Btn label="Copy address" icon="copy-outline" onPress={() => void copyText(addr, 'Bot wallet address').then((r) => setNote(r === 'copied' ? 'Address copied' : ''))} />
        <Btn label="Solscan" icon="open-outline" onPress={() => void Linking.openURL(`https://solscan.io/account/${addr}`)} />
        {!compact ? (
          <Btn
            label={armed === 'wallet-backup' ? 'Tap again: show key' : 'Back up key'}
            icon="shield-checkmark-outline"
            disabled={busy !== null}
            onPress={() =>
              confirmTap('wallet-backup', async () => {
                const r = await api<{ secret: string }>('/cryptobot/wallet/backup', 'POST', { confirm: 'BACKUP' });
                setBackup(r.secret);
              })
            }
          />
        ) : null}
      </View>
      {note ? <Text style={[s.small, { color: GREEN }]}>{note}</Text> : null}
      {backup ? (
        <View style={[s.subCard, { borderColor: ORANGE }]}>
          <Text style={[s.small, { color: ORANGE, fontFamily: 'Inter_700Bold' }]}>Backup key: anyone with this can spend the wallet</Text>
          <Text style={[s.small, { color: colors.foreground, marginTop: 4 }]} selectable>{backup}</Text>
          <Text style={[s.small, { color: colors.mutedForeground, marginTop: 4 }]}>
            Save it in a password manager. To withdraw by hand, import it in Phantom (Add wallet → Import private key).
          </Text>
          <View style={s.btnRow}>
            <Btn label="Copy key" icon="copy-outline" onPress={() => void copyText(backup, 'Bot wallet backup key').then((r) => setNote(r === 'copied' ? 'Key copied' : ''))} />
            <Btn label="Hide" icon="eye-off-outline" onPress={() => setBackup(null)} />
          </View>
        </View>
      ) : null}
      {rpc && !rpc.custom && !compact ? (
        <Text style={[s.small, { color: colors.mutedForeground }]}>RPC: {rpc.host} (public). Set SOLANA_RPC_URL to a paid endpoint before trading real SOL.</Text>
      ) : null}
      {!compact ? (
        <View style={s.btnRow}>
          <Btn
            label={armed === 'wallet-del' ? 'Tap again to remove' : 'Remove wallet'}
            icon="trash-outline"
            tone="danger"
            disabled={busy !== null}
            onPress={() => confirmTap('wallet-del', () => api('/cryptobot/wallet', 'DELETE', backup ? { confirm: 'BACKED_UP' } : undefined))}
          />
        </View>
      ) : null}
    </View>
  );
}
