import * as THREE from 'three';
import { CameraHands } from './camera-hands.js?v=5';

const tf = window.tf;

const ui = {
    status: document.getElementById('status'),
    comparisons: document.getElementById('comparisons'),
    swaps: document.getElementById('swaps'),
    time: document.getElementById('time'),
    mlChoice: document.getElementById('ml-choice'),
    mlExplain: document.getElementById('ml-explain'),
    resultsBody: document.getElementById('results-body'),
    xrStatus: document.getElementById('xr-status')
};

// 1. THREE.JS + WEBXR СЦЕНА

const scene = new THREE.Scene();
scene.background = null;

const camera3D = new THREE.PerspectiveCamera(
    55,
    window.innerWidth / window.innerHeight,
    0.01,
    30
);
camera3D.position.set(0, 0, 0);

const renderer = new THREE.WebGLRenderer({
    antialias: true,
    alpha: true
});
renderer.setPixelRatio(window.devicePixelRatio);
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.setClearColor(0x000000, 0);
renderer.domElement.id = 'three-canvas';
renderer.xr.enabled = true;

document.body.appendChild(renderer.domElement);

// AR uses a real-world hit pose in the same local reference space as Three.js.
// The group is never parented to the camera: sorting only changes its children.
let activeXRMode = null;
const blockRoot = new THREE.Group();
scene.add(blockRoot);
blockRoot.visible = false;
const AR_SCALE = 0.095;
const AR_SPACING = 0.72 * AR_SCALE;
const ar = { session: null, source: null, placed: false, pending: false,
    generation: 0, anchor: null, referenceSpace: null, resetHandler: null };
const reticle = new THREE.Group();
const ring = new THREE.Mesh(new THREE.RingGeometry(0.075, 0.09, 40),
    new THREE.MeshBasicMaterial({color: 0x46ffb0, side: THREE.DoubleSide}));
ring.rotation.x = -Math.PI / 2;
ring.position.y = 0.002;
reticle.add(ring);
// Only the small ring is shown during scanning; no virtual grid or floor.
reticle.visible = false;
scene.add(reticle);
const up = new THREE.Vector3(0, 1, 0);
const surfaceMatrix = new THREE.Matrix4();
const placementButton = document.getElementById('btn-place');
const moveButton = document.getElementById('btn-relocate');
const arHint = document.getElementById('ar-hint');
function setARHint(text) { if (arHint.textContent !== text) arHint.textContent = text; }
let tappedIndex = null;
let cameraHands = null;
let handMode = 'waiting';
let handMessage = '';
let lastHandSeen = 0;
let cameraMisses = 0;
let cameraOpenFrames = 0;
let cameraNeedsOpen = false;
let cameraWasLost = false;
const handDebug = document.getElementById('hand-debug-status');
const aimMarker = new THREE.Mesh(new THREE.SphereGeometry(0.007,12,8),new THREE.MeshBasicMaterial({color:0xffd54a,depthTest:false}));
aimMarker.visible=false;aimMarker.renderOrder=10;blockRoot.add(aimMarker);
function setHandDebug(text){if(handDebug.textContent!==text)handDebug.textContent=text;}
let pinchDown = false;
let grab = null;
let nativeSource = null;
let mlPreparing = false;
const launchMessage = document.getElementById('launch-message');
const startButton = document.getElementById('btn-start');
const stopButton = document.getElementById('btn-stop');
function refreshARControls() {
    const active = activeXRMode === 'immersive-ar';
    document.getElementById('landing').hidden = active;
    document.getElementById('ar-ui').hidden = !active;
    document.getElementById('scan-actions').hidden = !active || ar.placed;
    document.getElementById('sort-actions').hidden = !active || !ar.placed;
    placementButton.disabled = !reticle.visible || ar.pending || sortingBusy;
    moveButton.disabled = sortingBusy || mlPreparing || !!xrSelected || !!xrHandSelected;
    startButton.disabled = !ar.placed || !blockRoot.visible || sortingBusy || mlPreparing || !!xrHandSelected || !!xrSelected;
    startButton.hidden = sortingBusy;
    stopButton.hidden = !sortingBusy;
}
function clearAnchor() {
    if (ar.anchor) { try { ar.anchor.delete(); } catch (_) {} }
    ar.anchor = null;
}
function resetARPlacement() {
    cancelHandGrab();
    ar.generation++;
    clearAnchor();
    ar.placed = false;
    ar.pending = false;
    tappedIndex = null;
    reticle.visible = false;
    blockRoot.visible = false;
    setARHint('Повільно наведіть камеру на стіл або підлогу.');
    refreshARControls();
}
function requestPlacement() {
    if (activeXRMode !== 'immersive-ar' || ar.placed || sortingBusy) return;
    if (!reticle.visible) {
        setARHint('Спочатку знайдіть горизонтальну поверхню.');
        return;
    }
    ar.pending = true;
    refreshARControls();
}
function onARSelect(event) {
    // Selection can confirm surface placement, but never sorts by screen taps.
    if (!ar.placed) requestPlacement();
}
function cleanupAR() {
    cameraHands?.close(); cameraHands = null; handMode = 'waiting'; handMessage = ''; cancelHandGrab();
    ar.generation++;
    clearAnchor();
    if (ar.source) { try { ar.source.cancel(); } catch (_) {} }
    if (ar.session) ar.session.removeEventListener('select', onARSelect);
    if (ar.referenceSpace && ar.resetHandler) ar.referenceSpace.removeEventListener('reset', ar.resetHandler);
    Object.assign(ar, {session:null, source:null, placed:false, pending:false, referenceSpace:null, resetHandler:null});
    reticle.visible = false;
    blockRoot.position.set(0, 0, 0);
    blockRoot.quaternion.identity();
    blockRoot.visible = false;
    tappedIndex = null;
    refreshARControls();
}
async function setupARSurface(session) {
    ar.session = session;
    session.addEventListener('select', onARSelect);
    ar.referenceSpace = renderer.xr.getReferenceSpace();
    ar.resetHandler = () => {
        // A discontinuous tracking reset invalidates an unanchored world pose.
        if (ar.placed && !ar.anchor) {
            isAnimating = false;
            cancelHandGrab();
            xrHandSelected = xrSelected = xrSelectedController = activeHand = null;
            xrHandWasPinching = false;
            resetARPlacement();
            renderBlocks(currentArray);
        }
    };
    ar.referenceSpace?.addEventListener('reset', ar.resetHandler);
    try {
        const viewer = await session.requestReferenceSpace('viewer');
        const source = await session.requestHitTestSource({space: viewer, entityTypes: ['plane']});
        if (ar.session !== session) { try { source.cancel(); } catch (_) {} return; }
        ar.source = source;
    } catch (error) {
        if (ar.session === session) setARHint('Пошук поверхонь недоступний: ' + error.message);
    }
}
function updateARSurface(frame) {
    if (activeXRMode !== 'immersive-ar' || !frame || !ar.source) return;
    const ref = renderer.xr.getReferenceSpace();
    if (!ref) return;
    const trackedViewer = frame.getViewerPose(ref);
    if (!trackedViewer || trackedViewer.emulatedPosition) { blockRoot.visible = false; reticle.visible = false; ar.pending = false; setARHint('Втрачено відстеження. Повільно поверни телефон.'); refreshARControls(); return; }
    if (ar.placed) {
        blockRoot.visible = !ar.anchor;
        if (ar.anchor) {
            let pose = null;
            try { pose = frame.getPose(ar.anchor.anchorSpace, ref); } catch (_) {}
            // Keep last valid pose but hide while tracking is lost.
            blockRoot.visible = !!pose;
            if (pose) {
                surfaceMatrix.fromArray(pose.transform.matrix);
                blockRoot.position.setFromMatrixPosition(surfaceMatrix);
                blockRoot.quaternion.setFromRotationMatrix(surfaceMatrix).multiply(ar.anchorYaw);
                blockRoot.updateMatrixWorld(true);
            }
        }
        setARHint(blockRoot.visible ? (handMessage || 'Блоки розміщено. Покажи руку.') : 'Відновлюємо просторове відстеження…');
        refreshARControls();
        return;
    }
    let hit = null;
    let pose = null;
    for (const candidate of frame.getHitTestResults(ar.source)) {
        const candidatePose = candidate.getPose(ref);
        if (!candidatePose) continue;
        surfaceMatrix.fromArray(candidatePose.transform.matrix);
        const normal = new THREE.Vector3().setFromMatrixColumn(surfaceMatrix, 1).normalize();
        if (normal.dot(up) >= Math.cos(Math.PI / 12)) { hit = candidate; pose = candidatePose; break; }
    }
    reticle.visible = !!hit;
    if (!hit) {
        ar.pending = false;
        setARHint('Шукаємо горизонтальну поверхню: наведіть камеру на стіл або підлогу.');
        refreshARControls();
        return;
    }
    surfaceMatrix.fromArray(pose.transform.matrix);
    reticle.position.setFromMatrixPosition(surfaceMatrix);
    const hitQuaternion = new THREE.Quaternion().setFromRotationMatrix(surfaceMatrix);
    const normal = up.clone().applyQuaternion(hitQuaternion);
    // Face the row toward the viewer at placement, then freeze that orientation.
    const viewerPose = frame.getViewerPose(ref);
    let front = new THREE.Vector3(0, 0, 1).applyQuaternion(hitQuaternion);
    if (viewerPose) {
        const v = viewerPose.transform.position;
        const toward = new THREE.Vector3(v.x,v.y,v.z).sub(reticle.position);
        toward.addScaledVector(normal, -toward.dot(normal));
        if (toward.lengthSq() > 0.0001) front = toward.normalize();
    }
    const right = new THREE.Vector3().crossVectors(normal, front).normalize();
    front.crossVectors(right, normal).normalize();
    reticle.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(right, normal, front));
    setARHint('Поверхню знайдено. Натисни «Розмістити».');
    if (ar.pending && !sortingBusy) {
        ar.pending = false;
        ar.placed = true;
        blockRoot.position.copy(reticle.position);
        blockRoot.quaternion.copy(reticle.quaternion);
        blockRoot.visible = true;
        reticle.visible = false;
        blockRoot.updateMatrixWorld(true);
        renderBlocks(currentArray);
        setARHint('Блоки на поверхні');
        ui.xrStatus.textContent = 'локальні координати кімнати';
        setStatus('Зведи великий і вказівний пальці над блоком, перемісти та розведи пальці.');
        // Optional native anchor: use it only if the XR runtime supports anchors.
        // Its pose may be refined by tracking; keep the initial orientation offset.
        if (typeof hit.createAnchor === 'function') {
            const generation = ar.generation;
            const session = ar.session;
            const yaw = hitQuaternion.clone().invert().multiply(blockRoot.quaternion);
            try {
                hit.createAnchor().then(anchor => {
                    if (ar.session !== session || ar.generation !== generation || !ar.placed) { anchor.delete(); return; }
                    ar.anchorYaw = yaw;
                    ar.anchor = anchor;
                    ui.xrStatus.textContent = 'WebXR Anchor';
                }).catch(() => {}); // Local reference-space placement remains available.
            } catch (_) {}
        }
    }
    refreshARControls();
}
placementButton.addEventListener('click', requestPlacement);
moveButton.addEventListener('click', () => {
    if (activeXRMode !== 'immersive-ar' || sortingBusy || mlPreparing || xrSelected || xrHandSelected) return;
    resetARPlacement();
    renderBlocks(currentArray);
});
// Overlay buttons must never be treated as taps on virtual blocks.
const overlay = document.getElementById('overlay');
overlay.addEventListener('beforexrselect', event => {
    if (event.target.closest?.('button, select, details, .bar')) event.preventDefault();
});
async function setupXRButtons() {
    const button = document.getElementById('btn-ar');
    try {
        if (!window.isSecureContext || !navigator.xr || !(await navigator.xr.isSessionSupported('immersive-ar'))) {
            launchMessage.textContent = 'Справжній AR недоступний. Потрібні HTTPS, сумісний браузер і пристрій з WebXR immersive-ar. Імітація не запускається.';
            return;
        }
        launchMessage.textContent = 'Наведи телефон на добре освітлений стіл або підлогу.';
        button.disabled = false;
        button.addEventListener('click', async () => {
            button.disabled = true;
            let session;
            try {
                // The phone interface needs DOM Overlay; headsets may use native select/hand input instead.
                const handheld = /Android|iPhone|iPad/i.test(navigator.userAgent) && !/Oculus|Quest|Pico/i.test(navigator.userAgent);
                session = await navigator.xr.requestSession('immersive-ar', {
                    requiredFeatures: handheld ? ['local', 'hit-test', 'dom-overlay'] : ['local', 'hit-test'],
                    optionalFeatures: handheld ? ['anchors', 'hand-tracking', 'camera-access'] : ['dom-overlay', 'anchors', 'hand-tracking', 'camera-access'],
                    domOverlay: {root: overlay}
                });
                activeXRMode = 'immersive-ar';
                renderer.xr.setReferenceSpaceType('local');
                await renderer.xr.setSession(session);
                await setupARSurface(session);
                if (handheld || !Array.from(session.inputSources).some(source => source.hand)) {
                    cameraHands = new CameraHands(session, renderer.getContext(), onCameraHand, (state, reason) => {
                        if (ar.session !== session || handMode === 'native') return;
                        handMode = state === 'ready' ? 'camera' : 'unavailable';
                        handMessage = state === 'ready' ? 'Покажи руку камері. Зведи пальці над блоком.' : 'Жести камери недоступні: ' + reason;
                        if (state === 'error') cancelHandGrab();
                        setHandDebug(state === 'ready' ? 'Камера готова. Очікуємо кадри.' : reason);
                    });
                    handMessage = 'Завантажуємо розпізнавання рук…';
                    cameraHands.init();
                }
            } catch (error) {
                if (session) { try { await session.end(); } catch (_) {} }
                activeXRMode = null;
                cleanupAR();
                launchMessage.textContent = 'Не вдалося запустити AR: ' + error.message;
                button.disabled = false;
            }
        });
    } catch (error) { launchMessage.textContent = 'WebXR недоступний: ' + error.message; }
}
document.getElementById('exit-ar').addEventListener('click', () => renderer.xr.getSession()?.end());
const ambientLight = new THREE.AmbientLight(0xffffff, 0.9);
scene.add(ambientLight);
const keyLight = new THREE.DirectionalLight(0xffffff, 0.8);
keyLight.position.set(2.5, 4, 3);
scene.add(keyLight);
const raycaster = new THREE.Raycaster();
const controller1 = renderer.xr.getController(0);
const controller2 = renderer.xr.getController(1);
scene.add(controller1, controller2);
const hand1 = renderer.xr.getHand(0);
const hand2 = renderer.xr.getHand(1);
scene.add(hand1, hand2);
let xrHandSelected = null;
let xrHandWasPinching = false;
let activeHand = null;
renderer.xr.addEventListener('sessionstart', () => {
    isAnimating = false;
    resetARPlacement();
    renderBlocks(currentArray);
});
renderer.xr.addEventListener('sessionend', () => {
    activeXRMode = null;
    cancelHandGrab();
    isAnimating = false;
    xrHandSelected = xrSelected = xrSelectedController = activeHand = null;
    xrHandWasPinching = false;
    cleanupAR();
    renderBlocks(currentArray);
    document.getElementById('btn-ar').disabled = false;
    launchMessage.textContent = 'AR-сесію завершено. Можна запустити знову.';
});

// 4. ЗМІННІ ПРОЄКТУ

let currentArray = [7, 3, 8, 1, 6];
let blocks = [];

let isAnimating = false;
let comparisons = 0;
let swaps = 0;
let startTime = 0;
let mlModel = null;
let results = [];
let initialArray = [...currentArray];
let sortingBusy = false;

let xrSelected = null;
let xrSelectedController = null;

// 5. ML: АДАПТИВНИЙ ВИБІР АЛГОРИТМУ

class SortingML {
    constructor() {
        this.model = null;
        this.ready = false;
        this.algorithms = ['bubble', 'insertion', 'quick', 'merge'];
    }

    async init() {
        if (!tf) {
            ui.status.textContent = 'TensorFlow.js не завантажився. Доступна оцінка вартості без ML.';
            this.ready = false;
            return;
        }

        await tf.ready();
        this.createModel();
        await this.train();

        this.ready = true;
        ui.status.textContent = 'ML-модель готова. Можна запускати Auto-ML.';
    }

    createModel() {
        this.model = tf.sequential();

        this.model.add(tf.layers.dense({
            units: 16,
            activation: 'relu',
            inputShape: [5]
        }));

        this.model.add(tf.layers.dense({
            units: 12,
            activation: 'relu'
        }));

        this.model.add(tf.layers.dense({
            units: 4,
            activation: 'softmax'
        }));

        this.model.compile({
            optimizer: tf.train.adam(0.025),
            loss: 'categoricalCrossentropy',
            metrics: ['accuracy']
        });
    }

    features(array) {
        const n = array.length;

        let inversions = 0;

        for (let i = 0; i < n; i++) {
            for (let j = i + 1; j < n; j++) {
                if (array[i] > array[j]) {
                    inversions++;
                }
            }
        }

        const maxInv = Math.max(1, n * (n - 1) / 2);
        const invRatio = inversions / maxInv;

        let orderedPairs = 0;

        for (let i = 0; i < n - 1; i++) {
            if (array[i] <= array[i + 1]) {
                orderedPairs++;
            }
        }

        const sortedness = n > 1 ? orderedPairs / (n - 1) : 1;

        const unique = new Set(array).size;
        const duplicateRatio = 1 - unique / n;

        const min = Math.min(...array);
        const max = Math.max(...array);
        const rangeNorm = Math.min(1, (max - min) / 20);

        return {
            raw: {
                n,
                sortedness,
                invRatio,
                duplicateRatio,
                rangeNorm
            },
            normalized: [
                n / 20,
                sortedness,
                invRatio,
                duplicateRatio,
                rangeNorm
            ]
        };
    }

    // Estimate the animation cost by simulating the same four algorithms.
    // The weights are the milliseconds of explicit pauses in their visualizations.
    costs(array) {
        const bubble = [...array];
        let b = 0;
        for (let i = 0; i < bubble.length - 1; i++) {
            for (let j = 0; j < bubble.length - i - 1; j++) {
                b += 210;
                if (bubble[j] > bubble[j + 1]) {
                    [bubble[j], bubble[j + 1]] = [bubble[j + 1], bubble[j]];
                    b += 155;
                }
            }
        }
        const insertion = [...array];
        let ins = 0;
        for (let i = 1; i < insertion.length; i++) {
            let key = insertion[i], j = i - 1;
            ins += 240;
            while (j >= 0 && insertion[j] > key) {
                insertion[j + 1] = insertion[j];
                j--;
                ins += 300;
            }
            insertion[j + 1] = key;
        }
        const quick = [...array];
        let q = 0;
        function partition(left, right) {
            if (left >= right) return;
            const pivot = quick[right];
            let i = left - 1;
            for (let j = left; j < right; j++) {
                q += 150;
                if (quick[j] <= pivot) {
                    i++;
                    [quick[i], quick[j]] = [quick[j], quick[i]];
                    q += 115;
                }
            }
            [quick[i + 1], quick[right]] = [quick[right], quick[i + 1]];
            q += 145;
            partition(left, i);
            partition(i + 2, right);
        }
        partition(0, quick.length - 1);
        let m = 0;
        function merge(a) {
            if (a.length < 2) return a;
            const mid = Math.ceil(a.length / 2);
            const left = merge(a.slice(0, mid)), right = merge(a.slice(mid));
            let i = 0, j = 0;
            const out = [];
            while (i < left.length && j < right.length) {
                m += 155;
                out.push(left[i] <= right[j] ? left[i++] : right[j++]);
            }
            m += a.length * 115;
            return out.concat(left.slice(i), right.slice(j));
        }
        merge(array);
        return [b, ins, q, m];
    }

    bestLabel(array) {
        const costs = this.costs(array);
        return costs.indexOf(Math.min(...costs));
    }

    randomArray(n, mode) {
        let arr = Array.from(
            { length: n },
            () => 1 + Math.floor(Math.random() * 20)
        );

        if (mode === 'almostSorted') {
            arr.sort((a, b) => a - b);

            const changes = Math.max(1, Math.floor(n * 0.15));

            for (let i = 0; i < changes; i++) {
                const a = Math.floor(Math.random() * n);
                const b = Math.floor(Math.random() * n);

                [arr[a], arr[b]] = [arr[b], arr[a]];
            }
        }

        if (mode === 'manyDuplicates') {
            arr = Array.from(
                { length: n },
                () => 1 + Math.floor(Math.random() * 5)
            );
        }

        return arr;
    }

    async train() {
        const xs = [];
        const ys = [];

        const modes = [
            'random',
            'almostSorted',
            'manyDuplicates'
        ];

        for (let i = 0; i < 900; i++) {
            const n = 3 + Math.floor(Math.random() * 14);
            const mode = modes[Math.floor(Math.random() * modes.length)];
            const arr = this.randomArray(n, mode);

            const f = this.features(arr);
            const label = this.bestLabel(arr);

            const oneHot = [0, 0, 0, 0];
            oneHot[label] = 1;

            xs.push(f.normalized);
            ys.push(oneHot);
        }

        const input = tf.tensor2d(xs);
        const output = tf.tensor2d(ys);

        const history = await this.model.fit(input, output, {
            epochs: 42,
            batchSize: 32,
            validationSplit: 0.2,
            shuffle: true,
            verbose: 0
        });

        const validation = history.history.val_acc ?? history.history.val_accuracy;
        this.validationAccuracy = validation?.[validation.length - 1];
        input.dispose();
        output.dispose();
    }

    predict(array) {
        const f = this.features(array);

        if (!this.ready || !this.model) {
            const label = this.bestLabel(array);

            return {
                algorithm: this.algorithms[label],
                probabilities: [0, 0, 0, 0].map((_, i) => i === label ? 1 : 0),
                features: f.raw
            };
        }

        const input = tf.tensor2d([f.normalized]);
        const prediction = this.model.predict(input);
        const probs = prediction.arraySync()[0];

        input.dispose();
        prediction.dispose();

        const index = probs.indexOf(Math.max(...probs));

        return {
            algorithm: this.algorithms[index],
            probabilities: probs,
            features: f.raw
        };
    }
}

// 6. 3D-БЛОКИ

function createTextTexture(value) {
    const canvas = document.createElement('canvas');

    canvas.width = 256;
    canvas.height = 256;

    const ctx = canvas.getContext('2d');

    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 122px Arial';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(value), 128, 136);

    return new THREE.CanvasTexture(canvas);
}

function createBlock(value, index, state = 'normal') {
    const height = 0.18 + (value / 20) * 0.9;

    const colors = {
        normal: 0x4a90e2,
        compare: 0xffc300,
        swap: 0xff4d4d,
        sorted: 0x2ecc71,
        selected: 0xbd7bff
    };

    const geometry = new THREE.BoxGeometry(0.52, height, 0.52);

    const material = new THREE.MeshStandardMaterial({
        color: colors[state] ?? colors.normal,
        metalness: 0.0,
        roughness: 0.35,
        emissive: state === 'selected' ? 0x3a0ca3 : 0x000000,
        emissiveIntensity: state === 'selected' ? 0.5 : 0
    });

    const cube = new THREE.Mesh(geometry, material);

    const labelMaterial = new THREE.MeshBasicMaterial({
        map: createTextTexture(value),
        transparent: true,
        side: THREE.DoubleSide
    });

    const labelFront = new THREE.Mesh(
        new THREE.PlaneGeometry(0.42, 0.42),
        labelMaterial
    );

    labelFront.position.set(0, Math.min(0, height / 2 - 0.21), 0.266);
    cube.add(labelFront);

    const labelBack = new THREE.Mesh(
        new THREE.PlaneGeometry(0.42, 0.42),
        labelMaterial.clone()
    );

    labelBack.position.set(0, Math.min(0, height / 2 - 0.21), -0.266);
    labelBack.rotation.y = Math.PI;
    cube.add(labelBack);
    const labelTop = new THREE.Mesh(new THREE.PlaneGeometry(0.46,0.46), labelMaterial.clone());
    labelTop.rotation.x = -Math.PI/2;
    labelTop.position.y = height/2 + 0.003;
    cube.add(labelTop);

    const factor = AR_SCALE;
    cube.scale.setScalar(factor);
    const spacing = 0.72 * factor;
    const startX = -(currentArray.length - 1) * spacing / 2;

    cube.position.set(
        startX + index * spacing,
        height * factor / 2 + 0.002,
        0
    );

    cube.userData = {
        value,
        index,
        isNumberBlock: true
    };

    return cube;
}

function renderBlocks(array, options = {}) {
    blocks.forEach(block => {
        if (block.parent) block.parent.remove(block);
        const textures = new Set();
        block.traverse(obj => {
            if (obj.geometry) obj.geometry.dispose();
            if (obj.material) {
                if (obj.material.map) textures.add(obj.material.map);
                obj.material.dispose();
            }
        });
        textures.forEach(texture => texture.dispose());
    });
    blocks = [];

    const compareSet = new Set(options.compare ?? []);
    const swapSet = new Set(options.swap ?? []);
    const sortedSet = new Set(options.sorted ?? []);
    const selectedSet = new Set(options.selected ?? []);

    array.forEach((value, index) => {
        let state = 'normal';

        if (sortedSet.has(index)) {
            state = 'sorted';
        }

        if (compareSet.has(index)) {
            state = 'compare';
        }

        if (swapSet.has(index)) {
            state = 'swap';
        }

        if (selectedSet.has(index)) state = 'selected';
        const block = createBlock(value, index, state);

        blockRoot.add(block);
        blocks.push(block);
    });
}

// 7. ДОПОМІЖНІ ФУНКЦІЇ

function setStatus(text) {
    ui.status.textContent = text;
}

function updateStats() {
    ui.comparisons.textContent = comparisons;
    ui.swaps.textContent = swaps;
}

function resetStats() {
    comparisons = 0;
    swaps = 0;
    ui.time.textContent = '0.00';
    updateStats();
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function markSorted() {
    for (let i = 0; i < currentArray.length; i++) {
        renderBlocks(currentArray, {
            sorted: Array.from(
                { length: i + 1 },
                (_, k) => k
            )
        });

        await sleep(70);
    }
}

// 8. АЛГОРИТМИ СОРТУВАННЯ

async function runBubble() {
    const arr = [...currentArray];
    const sortedIndices = [];

    for (let i = 0; i < arr.length - 1; i++) {
        for (let j = 0; j < arr.length - i - 1; j++) {
            if (!isAnimating) {
                return false;
            }

            comparisons++;
            updateStats();

            renderBlocks(arr, {
                compare: [j, j + 1],
                sorted: sortedIndices
            });

            await sleep(210);

            if (arr[j] > arr[j + 1]) {
                [arr[j], arr[j + 1]] = [arr[j + 1], arr[j]];

                swaps++;
                updateStats();

                renderBlocks(arr, {
                    swap: [j, j + 1],
                    sorted: sortedIndices
                });

                await sleep(155);
            }
        }

        sortedIndices.push(arr.length - 1 - i);
    }

    currentArray = arr;
    renderBlocks(currentArray);

    return true;
}

async function runInsertion() {
    const arr = [...currentArray];

    for (let i = 1; i < arr.length; i++) {
        const key = arr[i];
        let j = i - 1;

        renderBlocks(arr, {
            compare: [i]
        });

        await sleep(150);

        while (j >= 0) {
            if (!isAnimating) {
                return false;
            }

            comparisons++;
            updateStats();
            if (arr[j] <= key) break;

            renderBlocks(arr, {
                compare: [j, j + 1]
            });

            await sleep(175);

            arr[j + 1] = arr[j];

            swaps++;
            updateStats();

            renderBlocks(arr, {
                swap: [j, j + 1]
            });

            await sleep(125);

            j--;
        }

        arr[j + 1] = key;
        renderBlocks(arr);

        await sleep(90);
    }

    currentArray = arr;
    renderBlocks(currentArray);

    return true;
}

async function quickSortStep(arr, left, right) {
    if (left >= right) {
        return true;
    }

    if (!isAnimating) {
        return false;
    }

    const pivot = arr[right];
    let i = left - 1;

    for (let j = left; j < right; j++) {
        if (!isAnimating) {
            return false;
        }

        comparisons++;
        updateStats();

        renderBlocks(arr, {
            compare: [j, right]
        });

        await sleep(150);

        if (arr[j] <= pivot) {
            i++;

            [arr[i], arr[j]] = [arr[j], arr[i]];

            swaps++;
            updateStats();

            renderBlocks(arr, {
                swap: [i, j]
            });

            await sleep(115);
        }
    }

    [arr[i + 1], arr[right]] = [arr[right], arr[i + 1]];

    swaps++;
    updateStats();

    renderBlocks(arr, {
        swap: [i + 1, right]
    });

    await sleep(145);

    const leftOk = await quickSortStep(arr, left, i);
    const rightOk = await quickSortStep(arr, i + 2, right);

    return leftOk && rightOk;
}

async function runQuick() {
    const arr = [...currentArray];

    const success = await quickSortStep(
        arr,
        0,
        arr.length - 1
    );

    if (success) {
        currentArray = arr;
        renderBlocks(currentArray);
    }

    return success;
}

async function mergeSortStep(arr, left, right) {
    if (left >= right) {
        return true;
    }

    if (!isAnimating) {
        return false;
    }

    const mid = Math.floor((left + right) / 2);

    const leftOk = await mergeSortStep(arr, left, mid);
    const rightOk = await mergeSortStep(arr, mid + 1, right);

    if (!leftOk || !rightOk) {
        return false;
    }

    const temp = [];
    let i = left;
    let j = mid + 1;

    while (i <= mid && j <= right) {
        if (!isAnimating) {
            return false;
        }

        comparisons++;
        updateStats();

        renderBlocks(arr, {
            compare: [i, j]
        });

        await sleep(155);

        if (arr[i] <= arr[j]) {
            temp.push(arr[i++]);
        } else {
            temp.push(arr[j++]);
        }
    }

    while (i <= mid) {
        temp.push(arr[i++]);
    }

    while (j <= right) {
        temp.push(arr[j++]);
    }

    for (let k = 0; k < temp.length; k++) {
        if (!isAnimating) {
            return false;
        }

        arr[left + k] = temp[k];

        swaps++;
        updateStats();

        renderBlocks(arr, {
            swap: [left + k]
        });

        await sleep(115);
    }

    return true;
}

async function runMerge() {
    const arr = [...currentArray];

    const success = await mergeSortStep(
        arr,
        0,
        arr.length - 1
    );

    if (success) {
        currentArray = arr;
        renderBlocks(currentArray);
    }

    return success;
}

async function startSorting(algorithm) {
    if (activeXRMode === 'immersive-ar' && !ar.placed) { setARHint('Спочатку розмістіть блоки на поверхні.'); return; }
    if (sortingBusy || xrSelected || xrHandSelected) {
        return;
    }

    tappedIndex = null;
    ar.generation++; cancelHandGrab();
    sortingBusy = true;
    isAnimating = true;
    refreshARControls();
    resetStats();

    startTime = performance.now();

    ui.status.classList.add('sorting-active');

    setStatus(`Виконується ${algorithm.toUpperCase()}...`);

    let success = false;

    if (algorithm === 'bubble') {
        success = await runBubble();
    }

    if (algorithm === 'insertion') {
        success = await runInsertion();
    }

    if (algorithm === 'quick') {
        success = await runQuick();
    }

    if (algorithm === 'merge') {
        success = await runMerge();
    }

    const elapsed = (performance.now() - startTime) / 1000;

    ui.time.textContent = elapsed.toFixed(3);
    ui.status.classList.remove('sorting-active');

    const completed = success && isAnimating;
    isAnimating = false;

    if (completed) {
        await markSorted();

        setStatus(`${algorithm.toUpperCase()} завершено за ${elapsed.toFixed(2)} с`);

        addResult(
            algorithm,
            elapsed,
            comparisons,
            swaps
        );
    } else {
        renderBlocks(currentArray);
        setStatus('Сортування зупинено');
    }
    sortingBusy = false;
    refreshARControls();
}

function stopSorting() {
    isAnimating = false;

    ui.status.classList.remove('sorting-active');

    setStatus('Зупинено користувачем');
}

function generateRandomArray() {
    if (sortingBusy || xrSelected || xrHandSelected) {
        return;
    }

    tappedIndex = null;
    const n = Number(document.getElementById('array-size').value);
    const mode = document.getElementById('array-mode').value;
    currentArray = mlModel ? mlModel.randomArray(n, mode) : Array.from({length: n}, () => 1 + Math.floor(Math.random() * 14));
    initialArray = [...currentArray];

    renderBlocks(currentArray);
    resetStats();

    ui.mlChoice.textContent = '-';
    ui.mlExplain.textContent = 'Згенеровано новий масив. Натисніть Auto-ML для аналізу.';

    setStatus('Новий масив створено');
}

function addResult(algorithm, time, comp, swp) {
    results.unshift({
        algorithm,
        time,
        comp,
        swp
    });

    results = results.slice(0, 6);

    ui.resultsBody.innerHTML = results.map(row => `
        <tr>
            <td>${row.algorithm.toUpperCase()}</td>
            <td>${row.time.toFixed(3)} с</td>
            <td>${row.comp}</td>
            <td>${row.swp}</td>
        </tr>
    `).join('');
}

async function autoML() {
    if (activeXRMode === 'immersive-ar' && !ar.placed) { setARHint('Спочатку розмістіть блоки на поверхні.'); return; }
    if (sortingBusy || xrSelected || xrHandSelected) {
        return;
    }

    setStatus('ML аналізує масив...');

    if (!mlModel || !mlModel.ready) {
        setStatus('ML-модель ще не готова або недоступна. Оберіть алгоритм вручну.');
        return;
    }

    const result = mlModel.predict(currentArray);

    const {
        algorithm,
        probabilities,
        features
    } = result;

    ui.mlChoice.textContent = algorithm;

    const labels = [
        'Bubble',
        'Insertion',
        'Quick',
        'Merge'
    ];

    const probsText = probabilities
        .map((p, i) => `${labels[i]}: ${(p * 100).toFixed(1)}%`)
        .join('<br>');

    ui.mlExplain.innerHTML = `
        <strong>Ознаки масиву:</strong><br>
        n = ${features.n}<br>
        впорядкованість = ${features.sortedness.toFixed(2)}<br>
        інверсії = ${features.invRatio.toFixed(2)}<br>
        дублікати = ${features.duplicateRatio.toFixed(2)}<br>
        <br>
        <strong>Ймовірності:</strong><br>
        ${probsText}<br><br>
        <strong>Вибір моделі:</strong> ${algorithm.toUpperCase()}<br>
        <strong>Критерій навчання:</strong> оцінена тривалість анімації<br>
        <strong>Точність валідації:</strong> ${Number.isFinite(mlModel.validationAccuracy) ? (mlModel.validationAccuracy * 100).toFixed(1) + '%' : 'н/д'}
    `;

    setStatus(`ML обрав ${algorithm.toUpperCase()}`);

    startSorting(algorithm);
}

// 9. WEBXR-КОНТРОЛЕРИ

function getIntersections(controller) {
    const tempMatrix = new THREE.Matrix4();

    tempMatrix.identity().extractRotation(controller.matrixWorld);

    raycaster.ray.origin.setFromMatrixPosition(controller.matrixWorld);

    raycaster.ray.direction
        .set(0, 0, -1)
        .applyMatrix4(tempMatrix);

    return raycaster.intersectObjects(blocks, false);
}

function xrSelectStart(event) {
    if ((activeXRMode === 'immersive-ar' && (!ar.placed || !blockRoot.visible)) || sortingBusy || xrSelected || xrHandSelected || event.data?.hand || event.data?.targetRayMode !== 'tracked-pointer') {
        return;
    }

    const controller = event.target;
    const intersections = getIntersections(controller);

    if (intersections.length === 0) {
        return;
    }

    tappedIndex = null;
    xrSelected = intersections[0].object;
    xrSelectedController = controller;

    xrSelected.material.color.set(0xbd7bff);

    controller.attach(xrSelected);

    setStatus('XR: блок захоплено контролером');
}

function xrSelectEnd(event) {
    if (!xrSelected || xrSelectedController !== event.target) {
        return;
    }

    blockRoot.attach(xrSelected);

    reorderArrayByBlockPositions();

    xrSelected = null;
    xrSelectedController = null;

    renderBlocks(currentArray);

    setStatus('XR: блок переміщено та масив оновлено');
}

function reorderArrayByBlockPositions() {
    const ordered = blocks
        .map(block => ({
            value: block.userData.value,
            x: block.position.x
        }))
        .sort((a, b) => a.x - b.x)
        .map(item => item.value);

    const changed = ordered.some((value, i) => value !== currentArray[i]);
    currentArray = ordered;

    if (changed) swaps++;
    updateStats();
}

controller1.addEventListener('selectstart', xrSelectStart);
controller1.addEventListener('selectend', xrSelectEnd);

controller2.addEventListener('selectstart', xrSelectStart);
controller2.addEventListener('selectend', xrSelectEnd);

// 10. WEBXR HAND TRACKING

// Native WebXR supplies 3D joints. On phones MediaPipe supplies image
// landmarks; unproject the synchronized image ray into the fixed surface group.
function canUseHands() {
    return renderer.xr.isPresenting && ar.placed && blockRoot.visible && !sortingBusy && !mlPreparing && !xrSelected;
}
function cancelHandGrab() {
    if (grab && xrHandSelected && blocks.includes(xrHandSelected)) {
        xrHandSelected.position.copy(grab.home);
        xrHandSelected.material.color.set(grab.color);
        xrHandSelected.material.emissive.setHex(0);
        xrHandSelected.material.emissiveIntensity = 0;
    }
    grab = null; xrHandSelected = null; pinchDown = false; nativeSource = null; lastHandSeen = 0;
    cameraMisses=0; cameraOpenFrames=0; cameraNeedsOpen=false; cameraWasLost=false; aimMarker.visible=false;
}
function startHandGrab(block, localPoint) {
    if (!block || !localPoint) return;
    grab = {home:block.position.clone(),color:block.material.color.getHex(),offset:block.position.x-localPoint.x,
        target:block.userData.index,source:block.userData.index};
    xrHandSelected = block;
    block.material.color.setHex(0xbd7bff);
    block.material.emissive.setHex(0x3a0ca3);block.material.emissiveIntensity=0.5;
    handMessage='Блок захоплено. Перемісти руку вздовж ряду.';
    refreshARControls();
}
function moveHandGrab(localPoint) {
    if (!grab || !localPoint || !Number.isFinite(localPoint.x)) return;
    const min=-(currentArray.length-1)*AR_SPACING/2;
    const x=THREE.MathUtils.clamp(localPoint.x+grab.offset,min,min+(currentArray.length-1)*AR_SPACING);
    grab.target=THREE.MathUtils.clamp(Math.round((x-min)/AR_SPACING),0,currentArray.length-1);
    xrHandSelected.position.x=x;
    xrHandSelected.position.y=grab.home.y+0.025;
    xrHandSelected.position.z=0;
}
function releaseHandGrab() {
    if (!grab) return;
    const {source,target}=grab;
    if(source!==target){[currentArray[source],currentArray[target]]=[currentArray[target],currentArray[source]];swaps++;updateStats();}
    grab=null;xrHandSelected=null;renderBlocks(currentArray);refreshARControls();
    const sorted=currentArray.every((v,i)=>i===0||currentArray[i-1]<=v);
    handMessage=sorted?'Масив відсортовано!':'Розведи пальці та захопи наступний блок.';
    setStatus(sorted?'Ручне сортування завершено.':source===target?'Блок залишено на місці.':'Блоки поміняно місцями.');
}
function updatePinch(distance,close,open,pick,point) {
    lastHandSeen=performance.now();
    if(!pinchDown && distance<close){pinchDown=true;const block=pick();if(block)startHandGrab(block,point(block));}
    else if(pinchDown && distance>open){pinchDown=false;releaseHandGrab();}
    if(pinchDown && grab)moveHandGrab(point(xrHandSelected));
}
function findNearestBlockToPoint(world) {
    const local=blockRoot.worldToLocal(world.clone());let best=null,min=0.035;
    for(const block of blocks){
        const box=block.geometry.boundingBox || (block.geometry.computeBoundingBox(),block.geometry.boundingBox);
        const p=local.clone().sub(block.position).divide(block.scale);
        const d=box.distanceToPoint(p)*AR_SCALE;
        if(d<min){min=d;best=block;}
    }
    return best;
}
function nativeHandPose(frame,source,ref){
    try{
        const a=frame.getJointPose(source.hand.get('thumb-tip'),ref),b=frame.getJointPose(source.hand.get('index-finger-tip'),ref);
        if(!a||!b)return null;
        const thumb=new THREE.Vector3().copy(a.transform.position),index=new THREE.Vector3().copy(b.transform.position);
        return {source,center:thumb.clone().add(index).multiplyScalar(.5),distance:thumb.distanceTo(index)};
    }catch(_){return null;}
}
function updateXRHandInteraction(frame) {
    const sources=Array.from(ar.session?.inputSources || []).filter(source=>source.hand);
    if(sources.length && handMode!=='native'){
        cancelHandGrab();cameraHands?.close();cameraHands=null;handMode='native';handMessage='WebXR: зведи пальці біля блока.';
    }
    if(!canUseHands()){if(grab||pinchDown||lastHandSeen)cancelHandGrab();aimMarker.visible=false;return;}
    if(sources.length){
        const ref=renderer.xr.getReferenceSpace();
        const poses=sources.map(s=>nativeHandPose(frame,s,ref)).filter(Boolean);
        const hand=nativeSource?poses.find(p=>p.source===nativeSource):poses.find(p=>p.distance<.025)||poses[0];
        if(hand){
            if(!pinchDown && hand.distance<.025)nativeSource=hand.source;
            updatePinch(hand.distance,.025,.045,()=>findNearestBlockToPoint(hand.center),()=>blockRoot.worldToLocal(hand.center.clone()));
            if(!pinchDown)nativeSource=null;
        }
    }
    if(handMode==='native' && (grab||pinchDown)&&performance.now()-lastHandSeen>750){cancelHandGrab();refreshARControls();handMessage='Руку втрачено. Покажи її знову.';}
    if(handMode==='camera' && lastHandSeen && performance.now()-lastHandSeen>1800){
        const wasGrab=!!grab;
        cancelHandGrab();cameraNeedsOpen=wasGrab;cameraWasLost=true;
        refreshARControls();handMessage=wasGrab?'Руку втрачено. Блок повернуто. Покажи відкриту кисть.':'Покажи всю кисть камері.';
    }
}
function cameraRay(landmark,meta){
    const cameraWorld=new THREE.Matrix4().fromArray(meta.world);
    const inverseProjection=new THREE.Matrix4().fromArray(meta.projection).invert();
    const origin=new THREE.Vector3().setFromMatrixPosition(cameraWorld);
    const point=new THREE.Vector3(2*landmark.x-1,1-2*landmark.y,0.5).applyMatrix4(inverseProjection).applyMatrix4(cameraWorld);
    return new THREE.Ray(origin,point.sub(origin).normalize());
}
function cameraPick(ray){
    scene.updateMatrixWorld(true);raycaster.ray.copy(ray);
    const hit=raycaster.intersectObjects(blocks,false)[0];
    if (hit) return hit.object;
    // Allow a small aiming error near the block's silhouette.
    let best=null, distance=0.035;
    for (const block of blocks) {
        const center=block.getWorldPosition(new THREE.Vector3());
        const d=ray.distanceToPoint(center);
        if (d<distance && center.clone().sub(ray.origin).dot(ray.direction)>0) {distance=d;best=block;}
    }
    return best;
}
function rayToSurface(ray,block){
    blockRoot.updateMatrixWorld(true);
    const inverse=blockRoot.matrixWorld.clone().invert();
    const localRay=ray.clone().applyMatrix4(inverse);
    const y=grab?grab.home.y:block.position.y;
    // Intersect a horizontal plane through the grabbed block; if viewed
    // edge-on, fall back to the vertical plane of the row.
    const plane=Math.abs(localRay.direction.y)>.18?new THREE.Plane(new THREE.Vector3(0,1,0),-y):new THREE.Plane(new THREE.Vector3(0,0,1),0);
    return localRay.intersectPlane(plane,new THREE.Vector3());
}
function onCameraHand(points,meta){
    if(handMode!=='camera'||!canUseHands()||meta.generation!==ar.generation)return;
    const age=performance.now()-meta.time;
    if(age>1500){setHandDebug(`Повільний кадр: ${Math.round(age)} мс. Спробуй рухатися повільніше.`);return;}
    const a=points?.[4],b=points?.[8],w=points?.[0],middle=points?.[9];
    const d=(p,q)=>Math.hypot((p.x-q.x)*meta.aspect,p.y-q.y);
    const palm=a&&b&&w&&middle?Math.max(d(w,middle),points[5]&&points[17]?d(points[5],points[17]):0):0;
    if(!Number.isFinite(palm)||palm<.015){
        cameraMisses++;cameraOpenFrames=0;aimMarker.visible=false;
        setHandDebug(`Руку не знайдено · ${Math.round(age)} мс · пропуски: ${cameraMisses}`);
        if(cameraMisses>=2){
            if(grab)cameraWasLost=true;
            handMessage=grab?'Відновлюємо руку. Тримай пальці зведеними.':'Покажи всю кисть, включно із зап’ястям.';
        }
        return;
    }
    const ratio=d(a,b)/palm;
    if(!Number.isFinite(ratio))return;
    const recovering=cameraWasLost;
    cameraMisses=0;lastHandSeen=performance.now();
    const center={x:(a.x+b.x)/2,y:(a.y+b.y)/2};
    const ray=cameraRay(center,meta);
    const target=grab?xrHandSelected:cameraPick(ray);
    const point=target?rayToSurface(ray,target):null;
    // The dot is anchored to the physical row, not to the phone screen.
    aimMarker.visible=!!point;
    if(point){aimMarker.position.copy(point);aimMarker.position.y=(grab?grab.home.y:target.position.y)+.035;aimMarker.material.color.setHex(grab?0xbd7bff:0xffd54a);}
    setHandDebug(`Руку знайдено · пінцет: ${ratio.toFixed(2)} · ${Math.round(age)} мс · ${target?'блок '+target.userData.value:'поза блоками'}`);
    if(cameraNeedsOpen){
        handMessage='Розведи пальці перед новим захопленням.';
        if(ratio>.56){cameraNeedsOpen=false;cameraWasLost=false;}
        return;
    }
    if(recovering && grab && ratio>.56){
        // Never turn a tracking dropout into an accidental swap.
        cancelHandGrab();cameraNeedsOpen=true;refreshARControls();handMessage='Захоплення скасовано. Повтори жест.';return;
    }
    cameraWasLost=false;
    if(!grab){
        pinchDown=false;cameraOpenFrames=0;
        if(ratio<.36 && target && point){startHandGrab(target,point);pinchDown=!!grab;}
        else handMessage=target?'Руку знайдено. Зведи пальці над блоком.':'Руку знайдено. Наведи пальці на блок.';
        return;
    }
    // Two consecutive open observations avoid accidental release from jitter.
    if(ratio>.56){
        if(++cameraOpenFrames>=2){cameraOpenFrames=0;pinchDown=false;aimMarker.visible=false;releaseHandGrab();}
        return;
    }
    cameraOpenFrames=0;
    handMessage='Блок захоплено. Перемісти руку вздовж ряду.';
    if(point)moveHandGrab(point);
}

// 11. AR controls and rendering
async function runSelected() {
    if (!ar.placed || !blockRoot.visible || sortingBusy || mlPreparing || xrSelected || xrHandSelected) return;
    const algorithm = document.getElementById('algorithm').value;
    document.getElementById('more').open = false;
    if (algorithm !== 'ml') { await startSorting(algorithm); return; }
    const session = ar.session;
    if (!mlModel.ready) {
        mlPreparing = true;
        refreshARControls();
        setStatus('Навчаємо ML-модель…');
        try { await mlModel.init(); }
        catch (error) { console.error(error); setStatus('Не вдалося навчити ML. Обери ручний алгоритм.'); }
        finally { mlPreparing = false; refreshARControls(); }
    }
    if (ar.session !== session || !ar.placed || !blockRoot.visible) return;
    if (mlModel.ready) await autoML();
    else setStatus('ML недоступне. Обери інший алгоритм.');
}
startButton.addEventListener('click', runSelected);
stopButton.addEventListener('click', stopSorting);
document.getElementById('btn-generate').addEventListener('click', () => { if (!mlPreparing) generateRandomArray(); });
document.getElementById('btn-reset').addEventListener('click', () => {
    if (sortingBusy || mlPreparing || xrSelected || xrHandSelected) return;
    tappedIndex = null;
    currentArray = [...initialArray];
    renderBlocks(currentArray); resetStats(); setStatus('Початковий масив відновлено.');
});
renderer.setAnimationLoop((time, frame) => {
    if (!renderer.xr.isPresenting || !frame) return;
    updateARSurface(frame);
    updateXRHandInteraction(frame);
    if (handMode !== 'native' && ar.placed && blockRoot.visible && !sortingBusy && !mlPreparing && cameraHands) cameraHands.update(frame, renderer.xr.getReferenceSpace(), ar.generation, time);
    renderer.render(scene, camera3D);
});
window.addEventListener('resize', () => {
    if (renderer.xr.isPresenting) return;
    renderer.setSize(window.innerWidth, window.innerHeight);
});
mlModel = new SortingML();
resetStats();
setupXRButtons();
