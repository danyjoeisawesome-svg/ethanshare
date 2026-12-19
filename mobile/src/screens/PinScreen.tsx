import React, { useState } from 'react';
import { StyleSheet, Text, TextInput, View } from 'react-native';
import { Button, Card } from '../components/ui';
import Native from '../native/NativeEthanShare';
import { useTheme } from '../theme';

export function PinScreen({ pcName }: { pcName: string | null }) {
  const t = useTheme();
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (value: string) => {
    if (value.length !== 6 || busy) return;
    setBusy(true);
    setError(null);
    try {
      await Native.verifyPin(value);
    } catch (e: any) {
      setError(e?.message ?? String(e));
      setPin('');
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={styles.wrap}>
      <Text style={[styles.title, { color: t.text }]}>Enter the PIN</Text>
      <Text style={[styles.lead, { color: t.text2 }]}>
        Type the 6-digit PIN shown on {pcName ? <Text style={styles.bold}>{pcName}</Text> : 'your PC'}.
      </Text>
      <Card>
        <TextInput
          value={pin}
          onChangeText={(v) => {
            const digits = v.replace(/\D/g, '').slice(0, 6);
            setPin(digits);
            if (digits.length === 6) submit(digits);
          }}
          keyboardType="number-pad"
          autoFocus
          maxLength={6}
          textContentType="oneTimeCode"
          autoComplete="one-time-code"
          accessibilityLabel="PIN"
          style={[styles.pin, { color: t.text, borderColor: t.border, backgroundColor: t.surface2 }]}
        />
        {error && <Text style={[styles.error, { color: t.err }]}>{error}</Text>}
        <Button title="Connect" onPress={() => submit(pin)} disabled={pin.length !== 6} busy={busy} style={styles.button} />
        <Button title="Cancel" kind="link" onPress={() => Native.disconnect()} />
      </Card>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { padding: 20, paddingTop: 32 },
  title: { fontSize: 28, fontWeight: '800' },
  lead: { fontSize: 16, marginTop: 6, marginBottom: 20, lineHeight: 22 },
  bold: { fontWeight: '700' },
  pin: {
    fontSize: 34,
    letterSpacing: 12,
    textAlign: 'center',
    borderWidth: 1,
    borderRadius: 14,
    paddingVertical: 12,
    fontVariant: ['tabular-nums'],
  },
  error: { marginTop: 12, fontSize: 15 },
  button: { marginTop: 16 },
});
