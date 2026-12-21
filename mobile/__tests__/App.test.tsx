/**
 * Renders the real screens with the native engine replaced by a stand-in that serves a given
 * state, and checks what a person would see and tap.
 */
import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import { DeviceEventEmitter, Text } from 'react-native';
import App from '../App';
import { EMPTY, type EngineState } from '../src/state';

jest.mock('../src/native/NativeEthanShare', () => ({
  __esModule: true,
  default: {
    getState: jest.fn(),
    getDeviceName: jest.fn(() => Promise.resolve('Pixel 9')),
    scanQr: jest.fn(),
    startPairing: jest.fn(() => Promise.resolve('{}')),
    verifyPin: jest.fn(() => Promise.resolve()),
    disconnect: jest.fn(),
    pickFiles: jest.fn(() => Promise.resolve(2)),
    download: jest.fn(() => Promise.resolve('down-1')),
    pause: jest.fn(),
    resume: jest.fn(),
    cancel: jest.fn(),
    clearFinished: jest.fn(),
    openFile: jest.fn(),
  },
}));
const mockNative = jest.requireMock('../src/native/NativeEthanShare').default;
// The real provider waits for the screen's measurements before rendering anything.
jest.mock('react-native-safe-area-context', () => require('react-native-safe-area-context/jest/mock').default);

async function render(state: Partial<EngineState>) {
  mockNative.getState.mockResolvedValue(JSON.stringify({ ...EMPTY, restoring: false, ...state }));
  let tree!: ReactTestRenderer.ReactTestRenderer;
  await ReactTestRenderer.act(async () => {
    tree = ReactTestRenderer.create(<App />);
  });
  return tree;
}

const texts = (tree: ReactTestRenderer.ReactTestRenderer) =>
  tree.root
    .findAllByType(Text)
    .map((n) => {
      const c = n.props.children;
      return Array.isArray(c) ? c.join('') : String(c);
    })
    .join('\n');

const button = (tree: ReactTestRenderer.ReactTestRenderer, label: string) =>
  tree.root.find((n) => n.props.accessibilityRole === 'button' && n.props.accessibilityLabel === label);

beforeEach(() => {
  for (const fn of Object.values(mockNative) as jest.Mock[]) fn.mockClear();
});

test('not paired: explains the steps and offers scanning or pasting the link', async () => {
  const tree = await render({});
  const s = texts(tree);
  expect(s).toContain('Scan the QR code it shows');
  expect(s).toContain('Paste the link instead');
  await ReactTestRenderer.act(async () => button(tree, 'Paste the link instead').props.onPress());
  expect(texts(tree)).toContain('Connect');
});

test('files shared from another app wait for pairing', async () => {
  const tree = await render({ pendingShare: 3 });
  expect(texts(tree)).toContain('3 files ready to send');
});

test('pairing: asks for the PIN shown on the named PC', async () => {
  const tree = await render({ pairing: true, pcName: 'DESKTOP-ETHAN' });
  const s = texts(tree);
  expect(s).toContain('Enter the PIN');
  expect(s).toContain('DESKTOP-ETHAN');
});

test('paired: send buttons, transfers with progress, and the PC’s shared files', async () => {
  const tree = await render({
    paired: true,
    pcName: 'DESKTOP-ETHAN',
    shared: [{ id: 'a1', name: 'holiday.mp4', kind: 'file', size: 1_500_000_000, fileCount: 1, mime: 'video/mp4', sha256: null }],
    transfers: [
      { id: 'up-1', direction: 'up', name: 'IMG_0001.jpg', size: 4_000_000, done: 1_000_000, speed: 32_000_000, status: 'active', error: null, sha256: null, verified: false, savedAs: null },
      { id: 'down-1', direction: 'down', name: 'report.pdf', size: 2_000_000, done: 2_000_000, speed: 0, status: 'done', error: null, sha256: 'ab'.repeat(32), verified: true, savedAs: 'content://media/external/downloads/7' },
    ],
  });
  const s = texts(tree);
  expect(s).toContain('DESKTOP-ETHAN');
  expect(s).toContain('Photos & videos');
  expect(s).toContain('25% · 32.0 MB/s');
  expect(s).toContain('Saved to Downloads/EthanShare · verified ✓');
  expect(s).toContain('holiday.mp4');

  await ReactTestRenderer.act(async () => button(tree, 'Download').props.onPress());
  expect(mockNative.download).toHaveBeenCalledWith('a1');
  await ReactTestRenderer.act(async () => button(tree, 'Photos & videos').props.onPress());
  expect(mockNative.pickFiles).toHaveBeenCalledWith(true);
  await ReactTestRenderer.act(async () => button(tree, 'Pause').props.onPress());
  expect(mockNative.pause).toHaveBeenCalledWith('up-1');
  await ReactTestRenderer.act(async () => button(tree, 'Open').props.onPress());
  expect(mockNative.openFile).toHaveBeenCalledWith('content://media/external/downloads/7');
});

test('live updates from the engine replace the screen', async () => {
  const tree = await render({});
  await ReactTestRenderer.act(async () => {
    DeviceEventEmitter.emit('EthanShareState', JSON.stringify({ ...EMPTY, restoring: false, paired: true, pcName: 'LAPTOP' }));
  });
  expect(texts(tree)).toContain('LAPTOP');
});

describe('scanning the QR code (Android)', () => {
  const { PermissionsAndroid, Platform } = require('react-native');
  const P = PermissionsAndroid.PERMISSIONS;
  const QR = 'https://192.168.1.20:47474/#t=tok&fp=' + 'A'.repeat(43);

  beforeEach(() => {
    jest.replaceProperty(Platform, 'OS', 'android');
    Object.defineProperty(Platform, 'Version', { value: 33, configurable: true });
    jest.spyOn(PermissionsAndroid, 'check').mockResolvedValue(false);
    jest.spyOn(PermissionsAndroid, 'requestMultiple').mockResolvedValue({ [P.POST_NOTIFICATIONS]: 'granted' });
  });
  afterEach(() => jest.restoreAllMocks());

  const tapScan = async (tree: ReactTestRenderer.ReactTestRenderer) => {
    await ReactTestRenderer.act(async () => {
      await button(tree, 'Scan QR code').props.onPress();
    });
  };

  test('asks for the camera, then scans with the in-app scanner and pairs', async () => {
    const ask = jest.spyOn(PermissionsAndroid, 'request').mockResolvedValue('granted');
    mockNative.scanQr.mockResolvedValue(QR);
    const tree = await render({});
    await tapScan(tree);
    expect(ask).toHaveBeenCalledWith(P.CAMERA, expect.anything());
    expect(mockNative.scanQr).toHaveBeenCalled();
    expect(mockNative.startPairing).toHaveBeenCalledWith(QR, 'Pixel 9');
  });

  test('without the camera, the paste field opens instead', async () => {
    jest.spyOn(PermissionsAndroid, 'request').mockResolvedValue('denied');
    const tree = await render({});
    await tapScan(tree);
    expect(mockNative.scanQr).not.toHaveBeenCalled();
    const s = texts(tree);
    expect(s).toContain('You can paste the link below instead');
    expect(s).toContain('Connect');
    expect(s).not.toContain('Open settings');
  });

  test('camera blocked for good: points to Settings and still offers pasting', async () => {
    jest.spyOn(PermissionsAndroid, 'request').mockResolvedValue('never_ask_again');
    const tree = await render({});
    await tapScan(tree);
    const s = texts(tree);
    expect(s).toContain('Camera access is turned off');
    expect(s).toContain('Open settings');
    expect(s).toContain('Connect');
  });

  test('"Paste the link instead" in the scanner opens the paste field without an error', async () => {
    jest.spyOn(PermissionsAndroid, 'request').mockResolvedValue('granted');
    mockNative.scanQr.mockRejectedValue(Object.assign(new Error('Paste the link instead.'), { code: 'paste' }));
    const tree = await render({});
    await tapScan(tree);
    const s = texts(tree);
    expect(s).toContain('Connect');
    expect(s).not.toContain('Paste the link instead.');
    expect(mockNative.startPairing).not.toHaveBeenCalled();
  });
});
