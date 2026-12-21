// EthanShare for Android: pair with the PC (QR code + PIN), then send and receive files.
// The transfers themselves run in the native engine (android/engine), so they keep going with
// the screen off; this UI only renders the engine's state.
import React, { useEffect, useState } from 'react';
import { ActivityIndicator, ScrollView, StatusBar, StyleSheet, Text, useColorScheme, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import Native from './src/native/NativeEthanShare';
import { HomeScreen } from './src/screens/HomeScreen';
import { PairScreen } from './src/screens/PairScreen';
import { PinScreen } from './src/screens/PinScreen';
import { useEngineState } from './src/state';
import { useTheme } from './src/theme';

export default function App() {
  return (
    <SafeAreaProvider>
      <Main />
    </SafeAreaProvider>
  );
}

function Main() {
  const t = useTheme();
  const dark = useColorScheme() === 'dark';
  const state = useEngineState();
  const [deviceName, setDeviceName] = useState('Android phone');

  useEffect(() => {
    Native.getDeviceName().then(setDeviceName, () => {});
  }, []);

  let screen: React.ReactNode;
  if (state.restoring && state.knownPc && !state.paired) {
    screen = (
      <View style={styles.center}>
        <ActivityIndicator color={t.accent} />
        <Text style={[styles.muted, { color: t.muted }]}>Reconnecting to {state.pcName ?? 'your PC'}…</Text>
      </View>
    );
  } else if (state.paired) {
    screen = <HomeScreen state={state} />;
  } else if (state.pairing) {
    screen = <PinScreen pcName={state.pcName} />;
  } else {
    screen = <PairScreen state={state} deviceName={deviceName} />;
  }

  return (
    <SafeAreaView style={[styles.fill, { backgroundColor: t.bg }]} edges={['top', 'left', 'right']}>
      <StatusBar barStyle={dark ? 'light-content' : 'dark-content'} />
      <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        {screen}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  scroll: { flexGrow: 1, paddingBottom: 32 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, paddingTop: 120 },
  muted: { fontSize: 15 },
});
