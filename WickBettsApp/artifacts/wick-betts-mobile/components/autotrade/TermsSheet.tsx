// The automated trading and copy trading terms: read, tick, type your name,
// accept. The server records the version, the text's fingerprint, the typed
// name, IP and device. No bot or copy group can be turned on before this.
import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { Btn, Field, GREEN, fmtTime, s as ui, type Api } from './shared';

interface Terms {
  title: string;
  version: string;
  fingerprint: string;
  sections: Array<{ heading: string; body: string }>;
  accepted: boolean;
  acceptance: { version: string; typedName: string; acceptedAt: string } | null;
}

export function TermsSheet({ visible, onClose, api, onAccepted }: { visible: boolean; onClose: () => void; api: Api; onAccepted: () => void }) {
  const colors = useColors();
  const [terms, setTerms] = useState<Terms | null>(null);
  const [agree, setAgree] = useState(false);
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [readToEnd, setReadToEnd] = useState(false);

  useEffect(() => {
    if (!visible) return;
    setError('');
    api<Terms>('/setup/terms').then(setTerms).catch((e: Error) => setError(e.message));
  }, [visible, api]);

  const accept = async () => {
    if (!terms) return;
    setSaving(true);
    setError('');
    try {
      await api('/setup/terms/accept', 'POST', { typedName: name, fingerprint: terms.fingerprint, agree });
      setAgree(false);
      setName('');
      onAccepted();
      onClose();
    } catch (e) {
      setError((e as Error).message);
      // The text changed underneath: load the new version.
      if ((e as { status?: number }).status === 409) api<Terms>('/setup/terms').then(setTerms).catch(() => undefined);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal visible={visible} animationType="slide" transparent onRequestClose={onClose}>
      <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.55)', justifyContent: 'flex-end' }}>
        <View style={{ maxHeight: '92%', backgroundColor: colors.background, borderTopLeftRadius: 18, borderTopRightRadius: 18, borderWidth: 1, borderColor: colors.border, padding: 18 }}>
          <View style={ui.rowBetween}>
            <Text style={[ui.cardTitle, { color: colors.foreground, flex: 1 }]}>{terms?.title ?? 'Automated trading terms'}</Text>
            <Pressable onPress={onClose} hitSlop={10} accessibilityRole="button" accessibilityLabel="Close">
              <Ionicons name="close" size={22} color={colors.mutedForeground} />
            </Pressable>
          </View>
          {!terms ? (
            error ? <Text style={[ui.small, { color: colors.destructive }]}>{error}</Text> : <ActivityIndicator style={{ margin: 30 }} color={colors.primary} />
          ) : (
            <>
              <Text style={[ui.small, { color: colors.mutedForeground }]}>Version {terms.version}</Text>
              <ScrollView
                style={{ marginTop: 10, maxHeight: 380 }}
                onScroll={(e) => {
                  const { layoutMeasurement, contentOffset, contentSize } = e.nativeEvent;
                  if (layoutMeasurement.height + contentOffset.y >= contentSize.height - 30) setReadToEnd(true);
                }}
                onContentSizeChange={(_, h) => { if (h < 380) setReadToEnd(true); }}
                scrollEventThrottle={100}>
                {terms.sections.map((sec) => (
                  <View key={sec.heading} style={{ marginBottom: 12 }}>
                    <Text style={{ color: colors.foreground, fontSize: 13, fontFamily: 'Inter_700Bold', marginBottom: 4 }}>{sec.heading}</Text>
                    <Text style={{ color: colors.foreground, fontSize: 12, lineHeight: 18, fontFamily: 'Inter_400Regular' }}>{sec.body}</Text>
                  </View>
                ))}
              </ScrollView>
              {terms.accepted && terms.acceptance ? (
                <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center', marginTop: 10 }}>
                  <Ionicons name="checkmark-circle" size={18} color={GREEN} />
                  <Text style={[ui.small, { color: GREEN, flex: 1 }]}>Accepted by {terms.acceptance.typedName} on {fmtTime(terms.acceptance.acceptedAt)}</Text>
                </View>
              ) : (
                <>
                  {!readToEnd ? <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 8 }]}>Scroll to the end to accept.</Text> : null}
                  <Pressable onPress={() => readToEnd && setAgree((v) => !v)} disabled={!readToEnd} accessibilityRole="checkbox" accessibilityState={{ checked: agree, disabled: !readToEnd }}
                    style={{ flexDirection: 'row', gap: 10, alignItems: 'flex-start', marginTop: 10, opacity: readToEnd ? 1 : 0.5 }}>
                    <Ionicons name={agree ? 'checkbox' : 'square-outline'} size={20} color={agree ? GREEN : colors.mutedForeground} />
                    <Text style={[ui.small, { color: colors.foreground, flex: 1 }]}>
                      I've read these terms. I understand bots and copy trading can lose money and can be affected by API delays, outages and software errors, and that WickBetts isn't responsible for those losses.
                    </Text>
                  </Pressable>
                  <Field label="Type your full name to sign" placeholder="First and last name" value={name} onChange={setName} />
                  {error ? <Text style={[ui.small, { color: colors.destructive, marginTop: 6 }]}>{error}</Text> : null}
                  <View style={[ui.btnRow, { marginTop: 10 }]}>
                    <Btn label={saving ? 'Saving…' : 'Accept and sign'} icon="create-outline" tone="go" disabled={saving || !agree || name.trim().length < 4} onPress={() => void accept()} />
                    <Btn label="Not now" onPress={onClose} />
                  </View>
                </>
              )}
            </>
          )}
        </View>
      </View>
    </Modal>
  );
}
