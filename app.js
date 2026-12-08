import * as THREE from 'three';
import { XRControllerModelFactory } from 'https://unpkg.com/three@0.128.0/examples/jsm/webxr/XRControllerModelFactory.js';
import { XRHandModelFactory } from 'https://unpkg.com/three@0.128.0/examples/jsm/webxr/XRHandModelFactory.js';

const tf = window.tf;

const ui = {
    status: document.getElementById('status'),
    comparisons: document.getElementById('comparisons'),
    swaps: document.getElementById('swaps'),
    time: document.getElementById('time'),
    mlChoice: document.getElementById('ml-choice'),
    mlExplain: document.getElementById('ml-explain'),
    resultsBody: document.getElementById('results-body'),
    handStatus: document.getElementById('hand-status'),
    currentGesture: document.getElementById('current-gesture'),
    xrStatus: document.getElementById('xr-status')
};

// 1. THREE.JS + WEBXR СЦЕНА

const scene = new THREE.Scene();
scene.background = null;

const camera3D = new THREE.PerspectiveCamera(
    55,
    window.innerWidth / window.innerHeight,
    0.1,
    100
);
camera3D.position.set(0, 1.25, 5);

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
const AR_SCALE = 0.12;
const AR_SPACING = 0.72 * AR_SCALE;
const ar = { session: null, source: null, placed: false, pending: false,
    generation: 0, anchor: null, referenceSpace: null, resetHandler: null };
const reticle = new THREE.Group();
const ring = new THREE.Mesh(new THREE.RingGeometry(0.075, 0.09, 40),
    new THREE.MeshBasicMaterial({color: 0x46ffb0, side: THREE.DoubleSide}));
ring.rotation.x = -Math.PI / 2;
ring.position.y = 0.002;
reticle.add(ring);
const footprint = new THREE.LineLoop(new THREE.BufferGeometry(),
    new THREE.LineBasicMaterial({color: 0x46ffb0}));
reticle.add(footprint);
reticle.visible = false;
scene.add(reticle);
const up = new THREE.Vector3(0, 1, 0);
const surfaceMatrix = new THREE.Matrix4();
const placementButton = document.getElementById('btn-place');
const moveButton = document.getElementById('btn-relocate');
const arHint = document.getElementById('ar-hint');
function setARHint(text) { arHint.textContent = text; }
function refreshARControls() {
    const scanning = activeXRMode === 'immersive-ar' && !ar.placed;
    placementButton.hidden = !scanning;
    placementButton.disabled = !reticle.visible || ar.pending || sortingBusy;
    moveButton.hidden = activeXRMode !== 'immersive-ar' || !ar.placed;
    moveButton.disabled = sortingBusy || !!xrSelected || !!xrHandSelected;
    arHint.hidden = activeXRMode !== 'immersive-ar';
    document.body.classList.toggle('ar-placed', activeXRMode === 'immersive-ar' && ar.placed);
}
function clearAnchor() {
    if (ar.anchor) { try { ar.anchor.delete(); } catch (_) {} }
    ar.anchor = null;
}
function resetARPlacement() {
    ar.generation++;
    clearAnchor();
    ar.placed = false;
    ar.pending = false;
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
function onARSelect() { if (!ar.placed) requestPlacement(); }
function cleanupAR() {
    ar.generation++;
    clearAnchor();
    if (ar.source) { try { ar.source.cancel(); } catch (_) {} }
    if (ar.session) ar.session.removeEventListener('select', onARSelect);
    if (ar.referenceSpace && ar.resetHandler) ar.referenceSpace.removeEventListener('reset', ar.resetHandler);
    Object.assign(ar, {session:null, source:null, placed:false, pending:false, referenceSpace:null, resetHandler:null});
    reticle.visible = false;
    blockRoot.position.set(0, 0, 0);
    blockRoot.quaternion.identity();
    blockRoot.visible = true;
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
            xrHandSelected = xrSelected = xrSelectedController = activeHand = null;
            xrHandWasPinching = false;
            resetARPlacement();
            renderBlocks(currentArray);
        }
    };
    ar.referenceSpace?.addEventListener('reset', ar.resetHandler);
    try {
        const viewer = await session.requestReferenceSpace('viewer');
        const source = await session.requestHitTestSource({space: viewer});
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
    if (ar.placed) {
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
    const halfWidth = ((currentArray.length - 1) * AR_SPACING + 0.52 * AR_SCALE) / 2;
    const d = 0.52 * AR_SCALE / 2;
    const oldGeometry = footprint.geometry;
    if (footprint.userData.halfWidth !== halfWidth) {
        footprint.geometry = new THREE.BufferGeometry().setFromPoints([
            new THREE.Vector3(-halfWidth,0.003,-d), new THREE.Vector3(halfWidth,0.003,-d),
            new THREE.Vector3(halfWidth,0.003,d), new THREE.Vector3(-halfWidth,0.003,d)]);
        oldGeometry.dispose();
        footprint.userData.halfWidth = halfWidth;
    }
    setARHint('Поверхню знайдено. Торкніться екрана, зробіть XR select або натисніть «Розмістити».');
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
        setStatus('Можна сортувати або вибрати іншу поверхню.');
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
                }).catch(() => {}); // Local reference-space placement remains available.
            } catch (_) {}
        }
    }
    refreshARControls();
}
placementButton.addEventListener('click', requestPlacement);
moveButton.addEventListener('click', () => {
    if (activeXRMode !== 'immersive-ar' || sortingBusy || xrSelected || xrHandSelected) return;
    resetARPlacement();
    renderBlocks(currentArray);
});
// Do not interpret a click on an overlay control as an XR placement gesture.
document.body.addEventListener('beforexrselect', event => {
    if (event.target.closest?.('button, select, .panel, .controls, .status-bar, #ar-hint')) event.preventDefault();
});
async function setupXRButtons() {
    for (const [id, mode] of [['btn-ar', 'immersive-ar'], ['btn-vr', 'immersive-vr']]) {
        const button = document.getElementById(id);
        try {
            if (!navigator.xr || !(await navigator.xr.isSessionSupported(mode))) {
                button.disabled = true;
                button.title = 'Цей пристрій не підтримує режим';
                continue;
            }
            button.disabled = false;
            button.addEventListener('click', async () => {
                try {
                    if (renderer.xr.isPresenting) {
                        await renderer.xr.getSession().end();
                        return;
                    }
                    const session = await navigator.xr.requestSession(mode, {
                        requiredFeatures: mode === 'immersive-ar' ? ['hit-test'] : [],
                        optionalFeatures: mode === 'immersive-ar' ? ['hand-tracking', 'dom-overlay', 'anchors'] : ['hand-tracking', 'dom-overlay'],
                        domOverlay: { root: document.body }
                    });
                    activeXRMode = mode;
                    renderer.xr.setReferenceSpaceType('local');
                    await renderer.xr.setSession(session);
                    if (mode === 'immersive-ar') await setupARSurface(session);
                } catch (error) {
                    activeXRMode = null;
                    setStatus('Не вдалося запустити XR: ' + error.message);
                }
            });
        } catch (error) {
            button.disabled = true;
        }
    }
}

const ambientLight = new THREE.AmbientLight(0xffffff, 0.65);
scene.add(ambientLight);

const keyLight = new THREE.DirectionalLight(0xffffff, 0.9);
keyLight.position.set(2.5, 4, 3);
scene.add(keyLight);

const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(18, 18),
    new THREE.MeshStandardMaterial({
        color: 0x1b263b,
        roughness: 0.85,
        metalness: 0.05,
        transparent: true,
        opacity: 0.32
    })
);
floor.rotation.x = -Math.PI / 2;
floor.position.y = -0.82;
scene.add(floor);

const gridHelper = new THREE.GridHelper(8, 24, 0x66d9ff, 0x27496d);
gridHelper.position.y = -0.8;
scene.add(gridHelper);

const raycaster = new THREE.Raycaster();
const controllerModelFactory = new XRControllerModelFactory();

// 2. WEBXR CONTROLLERS

const controller1 = renderer.xr.getController(0);
const controller2 = renderer.xr.getController(1);
scene.add(controller1, controller2);

const controllerGrip1 = renderer.xr.getControllerGrip(0);
const controllerGrip2 = renderer.xr.getControllerGrip(1);

controllerGrip1.add(
    controllerModelFactory.createControllerModel(controllerGrip1)
);
controllerGrip2.add(
    controllerModelFactory.createControllerModel(controllerGrip2)
);

scene.add(controllerGrip1, controllerGrip2);

function buildControllerRay() {
    const geometry = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(0, 0, 0),
        new THREE.Vector3(0, 0, -1.4)
    ]);

    const material = new THREE.LineBasicMaterial({
        color: 0x00e5ff
    });

    const line = new THREE.Line(geometry, material);
    line.name = 'XR Ray';

    return line;
}

controller1.add(buildControllerRay());
controller2.add(buildControllerRay());

// 3. WEBXR HAND TRACKING

const handModelFactory = new XRHandModelFactory();

const hand1 = renderer.xr.getHand(0);
const hand2 = renderer.xr.getHand(1);

hand1.add(handModelFactory.createHandModel(hand1, 'mesh'));
hand2.add(handModelFactory.createHandModel(hand2, 'mesh'));

scene.add(hand1);
scene.add(hand2);

let xrHandSelected = null;
let xrHandWasPinching = false;
let activeHand = null;

hand1.addEventListener('connected', () => {
    setStatus('WebXR Hand Tracking активний: ліва рука підключена');
});

hand2.addEventListener('connected', () => {
    setStatus('WebXR Hand Tracking активний: права рука підключена');
});

renderer.xr.addEventListener('sessionstart', () => {
    document.body.classList.toggle('ar-active', activeXRMode === 'immersive-ar');
    ui.xrStatus.textContent = activeXRMode === 'immersive-ar' ? 'AR' : 'VR';
    floor.visible = gridHelper.visible = activeXRMode !== 'immersive-ar';
    if (mpCamera) mpCamera.stop();
    document.getElementById(activeXRMode === 'immersive-ar' ? 'btn-ar' : 'btn-vr').textContent = 'Вийти з XR';
    ui.status.textContent = 'WebXR-сесію запущено. Можна користуватися контролером або рукою.';
    document.getElementById('video-container').style.display = 'none';
    desktopSelectedBlock = null;
    previousPinch = false;
    isAnimating = false;
    if (activeXRMode === 'immersive-ar') resetARPlacement();
    renderBlocks(currentArray);
});

renderer.xr.addEventListener('sessionend', () => {
    document.body.classList.remove('ar-active');
    ui.xrStatus.textContent = 'очікування';
    activeXRMode = null;
    isAnimating = false;
    cleanupAR();
    floor.visible = gridHelper.visible = true;
    document.getElementById('btn-ar').textContent = 'AR';
    document.getElementById('btn-vr').textContent = 'VR';
    startCamera();
    ui.status.textContent = 'Повернення до режиму камери.';
    document.getElementById('video-container').style.display = 'block';
    xrHandSelected = xrSelected = xrSelectedController = activeHand = null;
    xrHandWasPinching = false;
    renderBlocks(currentArray);
});

// 4. ЗМІННІ ПРОЄКТУ

let currentArray = [7, 3, 8, 1, 6, 2, 9, 4, 5];
let blocks = [];

let isAnimating = false;
let comparisons = 0;
let swaps = 0;
let startTime = 0;
let mlModel = null;
let results = [];
let initialArray = [...currentArray];
let sortingBusy = false;

let desktopSelectedBlock = null;
let desktopSelectedIndex = -1;
let previousPinch = false;
let previousGesture = 'none';
let gestureCooldown = false;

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
        metalness: 0.25,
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

    labelFront.position.set(0, height / 2 + 0.02, 0.266);
    cube.add(labelFront);

    const labelBack = new THREE.Mesh(
        new THREE.PlaneGeometry(0.42, 0.42),
        labelMaterial.clone()
    );

    labelBack.position.set(0, height / 2 + 0.02, -0.266);
    labelBack.rotation.y = Math.PI;
    cube.add(labelBack);

    const factor = activeXRMode === 'immersive-ar' ? AR_SCALE : activeXRMode ? 0.24 : 1;
    cube.scale.setScalar(factor);
    const spacing = 0.72 * factor;
    const startX = -(currentArray.length - 1) * spacing / 2;

    cube.position.set(
        startX + index * spacing,
        activeXRMode === 'immersive-ar' ? height * factor / 2 : activeXRMode ? height * factor / 2 - 0.35 : height / 2 - 0.75,
        activeXRMode === 'immersive-ar' ? 0 : activeXRMode ? -0.70 : -1.35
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
    if (sortingBusy || desktopSelectedBlock || xrSelected || xrHandSelected) {
        return;
    }

    sortingBusy = true;
    isAnimating = true;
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
}

function stopSorting() {
    isAnimating = false;

    ui.status.classList.remove('sorting-active');

    setStatus('Зупинено користувачем');
}

function generateRandomArray() {
    if (sortingBusy || desktopSelectedBlock || xrSelected || xrHandSelected) {
        return;
    }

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
    if (sortingBusy || desktopSelectedBlock || xrSelected || xrHandSelected) {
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
    if ((activeXRMode === 'immersive-ar' && (!ar.placed || !blockRoot.visible)) || sortingBusy || xrSelected || xrHandSelected || event.data?.hand) {
        return;
    }

    const controller = event.target;
    const intersections = getIntersections(controller);

    if (intersections.length === 0) {
        return;
    }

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

function getJointWorldPosition(hand, jointName) {
    const joint = hand.joints?.[jointName];

    if (!joint || joint.visible === false || hand.visible === false) {
        return null;
    }

    const position = new THREE.Vector3();

    joint.getWorldPosition(position);

    return position;
}

function isXRHandPinching(hand) {
    const thumbTip = getJointWorldPosition(hand, 'thumb-tip');
    const indexTip = getJointWorldPosition(hand, 'index-finger-tip');

    if (!thumbTip || !indexTip) {
        return false;
    }

    const distance = thumbTip.distanceTo(indexTip);

    return distance < 0.035;
}

function findNearestBlockToPoint(point) {
    let nearestBlock = null;
    let minDistance = 0.12;

    blocks.forEach(block => {
        const blockPosition = new THREE.Vector3();

        block.getWorldPosition(blockPosition);

        const distance = blockPosition.distanceTo(point);

        if (distance < minDistance) {
            minDistance = distance;
            nearestBlock = block;
        }
    });

    return nearestBlock;
}

function updateXRHandInteraction() {
    if (!renderer.xr.isPresenting || (activeXRMode === 'immersive-ar' && (!ar.placed || !blockRoot.visible)) || sortingBusy || xrSelected) {
        return;
    }

    const hand = activeHand || [hand1, hand2].find(h => isXRHandPinching(h));
    const indexTip = hand && getJointWorldPosition(hand, 'index-finger-tip');

    if (!indexTip) {
        if (xrHandSelected) {
            reorderArrayByBlockPositions();
            xrHandSelected = null;
            renderBlocks(currentArray);
        }
        activeHand = null;
        xrHandWasPinching = false;
        return;
    }

    const isPinching = isXRHandPinching(hand);

    if (isPinching && !xrHandWasPinching) {
        const block = findNearestBlockToPoint(indexTip);

        if (block) {
            activeHand = hand;
            xrHandSelected = block;

            xrHandSelected.material.color.set(0xbd7bff);
            xrHandSelected.material.emissive.set(0x3a0ca3);
            xrHandSelected.material.emissiveIntensity = 0.5;

            setStatus('WebXR Hand Tracking: блок захоплено рукою');
        }
    }

    if (isPinching && xrHandSelected) {
        // Convert the tracked hand from world coordinates to the surface's local coordinates.
        xrHandSelected.position.copy(blockRoot.worldToLocal(indexTip.clone()));
    }

    if (!isPinching && xrHandWasPinching && xrHandSelected) {
        reorderArrayByBlockPositions();

        xrHandSelected = null;
        activeHand = null;

        renderBlocks(currentArray);

        setStatus('WebXR Hand Tracking: блок відпущено, масив оновлено');
    }

    xrHandWasPinching = isPinching;
}

// 11. DESKTOP HAND TRACKING ЧЕРЕЗ MEDIAPIPE

function detectGesture(landmarks) {
    if (!landmarks) {
        return 'none';
    }

    const thumbTip = landmarks[4];
    const thumbIp = landmarks[3];

    const indexTip = landmarks[8];
    const indexMcp = landmarks[5];

    const middleTip = landmarks[12];
    const middleMcp = landmarks[9];

    const ringTip = landmarks[16];
    const ringMcp = landmarks[13];

    const pinkyTip = landmarks[20];
    const pinkyMcp = landmarks[17];

    const wrist = landmarks[0];
    const middleBase = landmarks[9];

    const handSize = Math.hypot(
        wrist.x - middleBase.x,
        wrist.y - middleBase.y
    );

    const pinchDist = Math.hypot(
        thumbTip.x - indexTip.x,
        thumbTip.y - indexTip.y
    );

    const isIndexUp = indexTip.y < indexMcp.y;
    const isMiddleUp = middleTip.y < middleMcp.y;
    const isRingUp = ringTip.y < ringMcp.y;
    const isPinkyUp = pinkyTip.y < pinkyMcp.y;

    const isThumbUp =
        thumbTip.y < thumbIp.y ||
        thumbTip.x > thumbIp.x;

    const upCount = [
        isIndexUp,
        isMiddleUp,
        isRingUp,
        isPinkyUp
    ].filter(Boolean).length;

    if (pinchDist < handSize * 0.33) {
        return 'pinch';
    }

    if (upCount === 0 && !isThumbUp) {
        return 'fist';
    }

    if (isIndexUp && !isMiddleUp && !isRingUp && !isPinkyUp) {
        return 'index';
    }

    if (isIndexUp && isMiddleUp && !isRingUp && !isPinkyUp) {
        return 'victory';
    }

    if (upCount >= 3) {
        return 'palm';
    }

    if (isThumbUp && !isIndexUp && !isMiddleUp && !isRingUp && !isPinkyUp) {
        return 'thumb_up';
    }

    return 'none';
}

function getGestureEmoji(gesture) {
    return {
        pinch: '🤏',
        fist: '👊',
        index: '☝️',
        victory: '✌️',
        palm: '🖐️',
        thumb_up: '👍',
        none: '❓'
    }[gesture] ?? '❓';
}

async function processGesture(gesture) {
    if (gestureCooldown) {
        return;
    }

    const cooldown = (ms) => {
        gestureCooldown = true;

        setTimeout(() => {
            gestureCooldown = false;
        }, ms);
    };

    if (gesture === 'victory') {
        cooldown(1100);
        startSorting('quick');
    }

    if (gesture === 'index') {
        cooldown(1100);
        startSorting('bubble');
    }

    if (gesture === 'palm') {
        cooldown(1700);
        autoML();
    }

    if (gesture === 'fist') {
        cooldown(700);
        stopSorting();
    }

    if (gesture === 'thumb_up') {
        cooldown(900);
        generateRandomArray();
    }
}

function desktopPoint(point) {
    // Map mirrored webcam coordinates into a plane through the number blocks.
    const video = document.getElementById('video');
    const scale = Math.max(innerWidth / (video.videoWidth || 640), innerHeight / (video.videoHeight || 480));
    const w = (video.videoWidth || 640) * scale, h = (video.videoHeight || 480) * scale;
    const x = ((1 - point.x) * w - (w - innerWidth) / 2) / innerWidth * 2 - 1;
    const y = 1 - ((point.y * h - (h - innerHeight) / 2) / innerHeight * 2);
    raycaster.setFromCamera(new THREE.Vector2(x, y), camera3D);
    const result = new THREE.Vector3();
    raycaster.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 0, 1), 1.35), result);
    return result;
}

function desktopGrabBlock(palmPos) {
    const x = desktopPoint(palmPos).x;

    let nearest = null;
    let nearestIndex = -1;
    let minDistance = 0.55;

    blocks.forEach((block, index) => {
        const dist = Math.abs(block.position.x - x);

        if (dist < minDistance) {
            minDistance = dist;
            nearest = block;
            nearestIndex = index;
        }
    });

    if (nearest && !sortingBusy) {
        desktopSelectedBlock = nearest;
        desktopSelectedIndex = nearestIndex;

        desktopSelectedBlock.material.color.set(0xbd7bff);
        desktopSelectedBlock.material.emissive.set(0x3a0ca3);
        desktopSelectedBlock.material.emissiveIntensity = 0.5;

        setStatus('Блок захоплено жестом пінцета');
    }
}

function desktopMoveBlock(palmPos) {
    if (!desktopSelectedBlock || sortingBusy) {
        return;
    }

    const {x: newX, y: newY} = desktopPoint(palmPos);

    desktopSelectedBlock.position.x = Math.max(
        -6,
        Math.min(6, newX)
    );

    desktopSelectedBlock.position.y = Math.max(
        -0.45,
        Math.min(1.4, newY)
    );
}

function desktopReleaseBlock() {
    if (!desktopSelectedBlock) {
        return;
    }

    reorderArrayByBlockPositions();
    setStatus('Порядок блоків оновлено');

    desktopSelectedBlock = null;
    desktopSelectedIndex = -1;

    renderBlocks(currentArray);
}

const video = document.getElementById('video');

let mpCamera = null;
const hands = typeof Hands === 'function' ? new Hands({
    locateFile: (file) =>
        `https://cdn.jsdelivr.net/npm/@mediapipe/hands/${file}`
}) : null;

hands?.setOptions({
    maxNumHands: 1,
    modelComplexity: 1,
    minDetectionConfidence: 0.55,
    minTrackingConfidence: 0.55
});

hands?.onResults((results) => {
    if (renderer.xr.isPresenting) {
        return;
    }

    if (
        results.multiHandLandmarks &&
        results.multiHandLandmarks.length > 0
    ) {
        const landmarks = results.multiHandLandmarks[0];

        const gesture = detectGesture(landmarks);
        const palmPos = landmarks[8];

        ui.handStatus.innerHTML = '✋ Рука виявлена';
        ui.currentGesture.innerHTML = `${getGestureEmoji(gesture)} ${gesture}`;

        if (gesture === 'pinch') {
            if (!previousPinch) {
                desktopGrabBlock(palmPos);
            }

            desktopMoveBlock(palmPos);

            previousPinch = true;
        } else {
            if (previousPinch) {
                desktopReleaseBlock();
            }

            previousPinch = false;
        }

        if (
            gesture !== previousGesture &&
            gesture !== 'pinch' &&
            gesture !== 'none'
        ) {
            processGesture(gesture);
        }

        previousGesture = gesture;
    } else {
        ui.handStatus.innerHTML = '👋 Покажіть руку перед камерою';
        ui.currentGesture.innerHTML = '❓';

        if (desktopSelectedBlock) {
            desktopReleaseBlock();
        }

        previousPinch = false;
        previousGesture = 'none';
    }
});

async function startCamera() {
    try {
        if (!hands || typeof Camera !== 'function') throw new Error('MediaPipe недоступний');
        mpCamera = new Camera(video, {
            onFrame: async () => {
                if (renderer.xr.isPresenting) return;
                await hands.send({
                    image: video
                });
            },
            width: 640,
            height: 480
        });

        await mpCamera.start();

        setStatus('Камера працює. Можна керувати жестами або кнопками.');
    } catch (error) {
        setStatus('Камера недоступна. Кнопки та WebXR залишаються доступними.');
        console.warn(error);
    }
}

// 12. UI-КНОПКИ

document
    .getElementById('btn-generate')
    .addEventListener('click', generateRandomArray);

document.getElementById('btn-reset').addEventListener('click', () => {
    if (sortingBusy || desktopSelectedBlock || xrSelected || xrHandSelected) return;
    currentArray = [...initialArray];
    renderBlocks(currentArray);
    resetStats();
    setStatus('Початковий масив відновлено для порівняння');
});

document
    .getElementById('btn-ml')
    .addEventListener('click', autoML);

document
    .getElementById('btn-bubble')
    .addEventListener('click', () => startSorting('bubble'));

document
    .getElementById('btn-insertion')
    .addEventListener('click', () => startSorting('insertion'));

document
    .getElementById('btn-quick')
    .addEventListener('click', () => startSorting('quick'));

document
    .getElementById('btn-merge')
    .addEventListener('click', () => startSorting('merge'));

document
    .getElementById('btn-stop')
    .addEventListener('click', stopSorting);

// 13. АНІМАЦІЙНИЙ ЦИКЛ WEBXR

function animate(time, frame) {
    updateARSurface(frame);
    updateXRHandInteraction();
    renderer.render(scene, camera3D);
}

renderer.setAnimationLoop(animate);

window.addEventListener('resize', () => {
    camera3D.aspect = window.innerWidth / window.innerHeight;
    camera3D.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
});

// 14. ЗАПУСК ПРОГРАМИ

async function init() {
    renderBlocks(currentArray);
    resetStats();

    setupXRButtons();
    startCamera();

    mlModel = new SortingML();
    const mlButton = document.getElementById('btn-ml');
    mlButton.disabled = true;
    try { await mlModel.init(); } catch (error) {
        console.error(error);
        setStatus('Не вдалося навчити модель. Ручні алгоритми доступні.');
    }
    mlButton.disabled = !mlModel.ready;
}

init();
