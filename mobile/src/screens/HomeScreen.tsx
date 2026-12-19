import React, { useState } from 'react';
import { Alert, Pressable, StyleSheet, Text, View } from 'react-native';
import { Button, Card, ProgressBar, SectionTitle } from '../components/ui';
import { formatBytes, formatEta, formatSpeed, shortHash } from '../format';
import Native from '../native/NativeEthanShare';
import { isActive, type EngineState, type SharedItem, type Transfer } from '../state';
import { useTheme } from '../theme';

export function HomeScreen({ state }: { state: EngineState }) {
  const t = useTheme();
  const [error, setError] = useState<string | null>(null);
  const finished = state.transfers.filter((x) => !isActive(x) && x.status !== 'paused');

  const pick = async (media: boolean) => {
    setError(null);
    try {
      await Native.pickFiles(media);
    } catch (e: any) {
      setError(e?.message ?? String(e));
    }
  };

  const download = async (item: SharedItem) => {
    setError(null);
    try {
      await Native.download(item.id);
    } catch (e: any) {
      setError(e?.message ?? String(e));
    }
  };

  const disconnect = () => {
    const running = state.transfers.some(isActive);
    if (!running) return Native.disconnect();
    Alert.alert('Disconnect?', 'Transfers are still running. They will stop.', [
      { text: 'Keep going', style: 'cancel' },
      { text: 'Disconnect', style: 'destructive', onPress: () => Native.disconnect() },
    ]);
  };

  return (
    <View style={styles.wrap}>
      <View style={styles.header}>
        <View style={styles.flex}>
          <Text style={[styles.small, { color: t.ok }]}>● Connected</Text>
          <Text style={[styles.pc, { color: t.text }]} numberOfLines={1}>
            {state.pcName ?? 'Your PC'}
          </Text>
        </View>
        <Button title="Disconnect" kind="secondary" onPress={disconnect} />
      </View>

      <Card style={styles.send}>
        <Text style={[styles.sendTitle, { color: t.text }]}>Send to PC</Text>
        <View style={styles.row}>
          <Button title="Photos & videos" onPress={() => pick(true)} style={styles.flex} />
          <Button title="Files" kind="secondary" onPress={() => pick(false)} style={styles.flex} />
        </View>
        <Text style={[styles.small, styles.hint, { color: t.muted }]}>
          Or use Share → EthanShare in any app. Transfers keep going with the screen off.
        </Text>
        {error && <Text style={[styles.error, { color: t.err }]}>{error}</Text>}
      </Card>

      {state.transfers.length > 0 && (
        <>
          <SectionTitle
            right={finished.length > 0 ? <Button title="Clear finished" kind="link" onPress={() => Native.clearFinished()} /> : undefined}>
            Transfers
          </SectionTitle>
          {state.transfers.map((x) => (
            <TransferRow key={x.id} transfer={x} />
          ))}
        </>
      )}

      <SectionTitle>{`From ${state.pcName ?? 'PC'}`}</SectionTitle>
      {state.shared.length === 0 ? (
        <Text style={[styles.empty, { color: t.muted }]}>
          Nothing shared yet. Drag files onto EthanShare on the PC and they appear here.
        </Text>
      ) : (
        state.shared.map((item) => (
          <Card key={item.id} style={styles.item}>
            <View style={styles.itemRow}>
              <View style={styles.flex}>
                <Text style={[styles.name, { color: t.text }]} numberOfLines={2}>
                  {item.kind === 'folder' ? `📁 ${item.name}` : item.name}
                </Text>
                <Text style={[styles.small, { color: t.muted }]}>
                  {formatBytes(item.size)}
                  {item.kind === 'folder' ? ` · ${item.fileCount} files · saved as a ZIP` : ''}
                </Text>
              </View>
              <Button title="Download" kind="secondary" onPress={() => download(item)} disabled={item.scanning} />
            </View>
          </Card>
        ))
      )}
    </View>
  );
}

function TransferRow({ transfer: x }: { transfer: Transfer }) {
  const t = useTheme();
  const pct = x.size > 0 ? x.done / x.size : x.status === 'done' ? 1 : 0;
  const up = x.direction === 'up';
  let meta: string;
  let color = t.muted;
  switch (x.status) {
    case 'queued':
      meta = 'Waiting…';
      break;
    case 'active':
      meta = [`${Math.floor(pct * 100)}%`, formatSpeed(x.speed), formatEta(x.size - x.done, x.speed)].filter(Boolean).join(' · ');
      break;
    case 'retrying':
      meta = 'Connection lost · retrying…';
      color = t.warn;
      break;
    case 'verifying':
      meta = 'The PC is checking the file…';
      break;
    case 'paused':
      meta = `Paused · ${Math.floor(pct * 100)}%`;
      break;
    case 'done':
      meta = up
        ? `Sent · ${x.verified ? `verified ✓ ${shortHash(x.sha256)}` : 'saved on the PC'}`
        : `Saved to Downloads/EthanShare${x.verified ? ` · verified ✓ ${shortHash(x.sha256)}` : ''}`;
      color = t.ok;
      break;
    case 'cancelled':
      meta = x.error ?? 'Cancelled';
      break;
    default:
      meta = x.error ?? 'Failed';
      color = t.err;
  }
  const open = !up && x.status === 'done' && x.savedAs ? () => Native.openFile(x.savedAs!) : undefined;

  return (
    <Card style={styles.item}>
      <Pressable onPress={open} disabled={!open} accessibilityRole={open ? 'button' : undefined}>
        <View style={styles.itemRow}>
          <Text style={[styles.arrow, { color: t.accent }]}>{up ? '↑' : '↓'}</Text>
          <View style={styles.flex}>
            <Text style={[styles.name, { color: t.text }]} numberOfLines={1}>
              {x.name}
            </Text>
            <Text style={[styles.small, { color: t.muted }]}>{formatBytes(x.size)}</Text>
          </View>
          {(x.status === 'active' || x.status === 'retrying' || x.status === 'queued') && (
            <Button title="Pause" kind="link" onPress={() => Native.pause(x.id)} />
          )}
          {(x.status === 'paused' || x.status === 'error') && (
            <Button title={x.status === 'error' ? 'Retry' : 'Resume'} kind="link" onPress={() => Native.resume(x.id)} />
          )}
          {(isActive(x) || x.status === 'paused') && x.status !== 'verifying' && (
            <Button title="Cancel" kind="link" onPress={() => Native.cancel(x.id)} accessibilityLabel={`Cancel ${x.name}`} />
          )}
          {open && <Button title="Open" kind="link" onPress={open} />}
        </View>
        {(isActive(x) || x.status === 'paused') && <ProgressBar value={pct} color={x.status === 'paused' ? t.muted : undefined} />}
        <Text style={[styles.small, styles.meta, { color }]}>{meta}</Text>
      </Pressable>
    </Card>
  );
}

const styles = StyleSheet.create({
  wrap: { padding: 16, paddingTop: 20 },
  header: { flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 16 },
  pc: { fontSize: 24, fontWeight: '800' },
  flex: { flex: 1 },
  row: { flexDirection: 'row', gap: 10 },
  send: { gap: 12 },
  sendTitle: { fontSize: 18, fontWeight: '700' },
  hint: { marginTop: 2 },
  small: { fontSize: 13 },
  error: { fontSize: 14 },
  empty: { fontSize: 14, lineHeight: 20 },
  item: { marginBottom: 10, paddingVertical: 12 },
  itemRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 6 },
  arrow: { fontSize: 20, fontWeight: '800', width: 18, textAlign: 'center' },
  name: { fontSize: 15, fontWeight: '600' },
  meta: { marginTop: 6 },
});
