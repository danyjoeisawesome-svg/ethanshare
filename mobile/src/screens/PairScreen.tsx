import React, { useState } from 'react';
import { Linking, PermissionsAndroid, Platform, StyleSheet, Text, TextInput, View } from 'react-native';
import { Button, Card } from '../components/ui';
import Native from '../native/NativeEthanShare';
import type { EngineState } from '../state';
import { useTheme } from '../theme';

/** Android 17 needs the local-network permission to reach the PC; 13+ asks before showing progress notifications. */
export async function askPermissions(): Promise<boolean> {
  if (Platform.OS !== 'android') return true;
  const v = Number(Platform.Version);
  const P = PermissionsAndroid.PERMISSIONS;
  const wanted = [
    ...(v >= 33 ? [P.POST_NOTIFICATIONS] : []),
    ...(v >= 37 ? [P.ACCESS_LOCAL_NETWORK] : []),
  ];
  if (!wanted.length) return true;
  const result = await PermissionsAndroid.requestMultiple(wanted);
  return v < 37 || result[P.ACCESS_LOCAL_NETWORK] === PermissionsAndroid.RESULTS.GRANTED;
}

/** The in-app scanner needs the camera; asked for when Scan is tapped. */
export async function askCamera(): Promise<'granted' | 'denied' | 'blocked'> {
  if (Platform.OS !== 'android') return 'granted';
  const P = PermissionsAndroid.PERMISSIONS.CAMERA;
  if (await PermissionsAndroid.check(P)) return 'granted';
  const r = await PermissionsAndroid.request(P, {
    title: 'Scan the QR code',
    message: 'EthanShare uses the camera only to read the QR code on your PC. Nothing is recorded.',
    buttonPositive: 'Continue',
  });
  if (r === PermissionsAndroid.RESULTS.GRANTED) return 'granted';
  return r === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN ? 'blocked' : 'denied';
}

const REVOKED: Record<string, string> = {
  pc: 'The PC disconnected this phone.',
  idle: 'The session ended after a while without activity.',
  expired: 'The session expired.',
  pc_closed: 'EthanShare was closed on the PC.',
  pc_restarted: 'EthanShare restarted on the PC.',
  not_paired: 'The PC no longer knows this phone.',
};

export function PairScreen({ state, deviceName }: { state: EngineState; deviceName: string }) {
  const t = useTheme();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pasting, setPasting] = useState(false);
  const [link, setLink] = useState('');
  const [cameraBlocked, setCameraBlocked] = useState(false);

  const connect = async (qr: string) => {
    setError(null);
    setBusy(true);
    try {
      await Native.startPairing(qr, deviceName);
    } catch (e: any) {
      setError(e?.message ?? String(e));
    } finally {
      setBusy(false);
    }
  };

  const scan = async () => {
    setError(null);
    setCameraBlocked(false);
    const camera = await askCamera();
    if (camera !== 'granted') {
      // The link works just as well: open the paste field right away.
      setPasting(true);
      setCameraBlocked(camera === 'blocked');
      setError(
        camera === 'blocked'
          ? 'Camera access is turned off for EthanShare. Allow it in Settings, or paste the link below.'
          : 'EthanShare needs the camera to scan the QR code. You can paste the link below instead.',
      );
      return;
    }
    if (!(await askPermissions())) {
      setError('EthanShare needs the "Nearby devices / local network" permission to reach your PC. Allow it in Settings → Apps → EthanShare → Permissions.');
      return;
    }
    try {
      const text = await Native.scanQr();
      await connect(text);
    } catch (e: any) {
      if (e?.code === 'cancelled') return;
      setPasting(true);
      if (e?.code !== 'paste') setError(e?.message ?? String(e));
    }
  };

  return (
    <View style={styles.wrap}>
      <Text style={[styles.title, { color: t.text }]}>EthanShare</Text>
      <Text style={[styles.lead, { color: t.text2 }]}>Send files between this phone and your PC over Wi-Fi.</Text>

      {state.pendingShare > 0 && (
        <Card style={[styles.note, { backgroundColor: t.accentSoft, borderColor: t.accentSoft }]}>
          <Text style={{ color: t.text }}>
            {state.pendingShare} file{state.pendingShare === 1 ? '' : 's'} ready to send. Pair with your PC and they’ll go right away.
          </Text>
        </Card>
      )}
      {state.revoked && (
        <Text style={[styles.muted, { color: t.muted }]}>{REVOKED[state.revoked] ?? 'Disconnected from the PC.'}</Text>
      )}

      <Card style={styles.card}>
        <Text style={[styles.step, { color: t.text }]}>1. Open EthanShare on your PC.</Text>
        <Text style={[styles.step, { color: t.text }]}>2. Scan the QR code it shows.</Text>
        <Text style={[styles.step, { color: t.text }]}>3. Type the PIN that appears on the PC.</Text>
        <Button title="Scan QR code" onPress={scan} busy={busy && !pasting} style={styles.primary} />
        {!pasting ? (
          <Button title="Paste the link instead" kind="link" onPress={() => setPasting(true)} />
        ) : (
          <View style={styles.paste}>
            <TextInput
              value={link}
              onChangeText={setLink}
              placeholder="https://192.168.…/#t=…&fp=…"
              placeholderTextColor={t.muted}
              autoCapitalize="none"
              autoCorrect={false}
              style={[styles.input, { color: t.text, borderColor: t.border, backgroundColor: t.surface2 }]}
            />
            <Button title="Connect" onPress={() => connect(link)} disabled={!link.trim()} busy={busy} />
          </View>
        )}
        {error && <Text style={[styles.error, { color: t.err }]}>{error}</Text>}
        {cameraBlocked && <Button title="Open settings" kind="link" onPress={() => Linking.openSettings()} />}
      </Card>

      <Text style={[styles.muted, { color: t.muted }]}>
        The phone and the PC must be on the same Wi-Fi, or connected through Direct mode on the PC. Files never leave your
        network.
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { padding: 20, paddingTop: 32 },
  title: { fontSize: 32, fontWeight: '800', letterSpacing: -0.5 },
  lead: { fontSize: 16, marginTop: 6, marginBottom: 20, lineHeight: 22 },
  card: { marginTop: 8 },
  note: { marginBottom: 12 },
  step: { fontSize: 16, marginBottom: 10, lineHeight: 22 },
  primary: { marginTop: 10, marginBottom: 4 },
  paste: { marginTop: 8, gap: 10 },
  input: { borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10, fontSize: 15 },
  error: { marginTop: 12, fontSize: 15, lineHeight: 21 },
  muted: { fontSize: 14, lineHeight: 20, marginTop: 16 },
});
