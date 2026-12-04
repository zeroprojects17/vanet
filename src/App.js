import React, { useState, useEffect, useRef } from 'react';
import { initializeApp } from 'firebase/app';
import {
  getAuth,
  signInWithEmailAndPassword,
  signOut,
  onAuthStateChanged,
  sendEmailVerification,
  EmailAuthProvider,
  reauthenticateWithCredential,
  multiFactor,
  TotpMultiFactorGenerator,
  getMultiFactorResolver
} from 'firebase/auth';
import { getDatabase, ref, onValue, set, update } from 'firebase/database';

// Firebase config loaded from .env
const firebaseConfig = {
  apiKey: process.env.REACT_APP_FIREBASE_API_KEY,
  authDomain: process.env.REACT_APP_FIREBASE_AUTH_DOMAIN,
  databaseURL: process.env.REACT_APP_FIREBASE_DATABASE_URL,
  projectId: process.env.REACT_APP_FIREBASE_PROJECT_ID,
  storageBucket: process.env.REACT_APP_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: process.env.REACT_APP_FIREBASE_MESSAGING_SENDER_ID,
  appId: process.env.REACT_APP_FIREBASE_APP_ID,
  measurementId: process.env.REACT_APP_FIREBASE_MEASUREMENT_ID
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getDatabase(app);

// CARLA-GA Constants (for live side-panel breakdown)
const GA_SAT_FLOW = 0.55;
const GA_STARTUP = 2.0;
const GA_SAFETY_BUF = 3.0;
const GA_W1 = 0.85;
const GA_W2 = 0.15;
const DEFAULT_DIST_M = 140.0;
const DEFAULT_SPEED_MPS = 25.0;

const CAR_OPTIONS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 15, 20];

// Renders an image with optional normalized [0..1] bounding boxes overlay
const BoundedDetectionImage = ({ src, alt, boxes, style, wrapperStyle }) => {
  const validBoxes = Array.isArray(boxes) ? boxes : [];

  return (
    <div style={{ position: 'relative', display: 'inline-block', ...wrapperStyle }}>
      <img src={src} alt={alt} style={{ display: 'block', ...style }} />
      {validBoxes.map((box, i) => {
        const xmin = Math.max(0, Math.min(1, Number(box.xmin ?? 0)));
        const ymin = Math.max(0, Math.min(1, Number(box.ymin ?? 0)));
        const xmax = Math.max(xmin + 0.02, Math.min(1, Number(box.xmax ?? 1)));
        const ymax = Math.max(ymin + 0.02, Math.min(1, Number(box.ymax ?? 1)));
        const labelText = box.label || 'Object';
        const isEv = /amb|ev|emergency/i.test(labelText);
        const color = isEv ? '#16a34a' : '#2563eb';
        const scorePct = typeof box.score === 'number'
          ? `${(box.score <= 1 ? box.score * 100 : box.score).toFixed(1)}%`
          : '';

        return (
          <div
            key={i}
            style={{
              position: 'absolute',
              left: `${xmin * 100}%`,
              top: `${ymin * 100}%`,
              width: `${(xmax - xmin) * 100}%`,
              height: `${(ymax - ymin) * 100}%`,
              border: `2px solid ${color}`,
              borderRadius: '3px',
              boxSizing: 'border-box',
              pointerEvents: 'none'
            }}
          >
            <span
              style={{
                position: 'absolute',
                top: '-16px',
                left: '-2px',
                backgroundColor: color,
                color: '#ffffff',
                fontSize: '9px',
                fontWeight: 'bold',
                padding: '1px 4px',
                borderRadius: '3px',
                whiteSpace: 'nowrap',
                lineHeight: 1.2
              }}
            >
              {labelText} {scorePct}
            </span>
          </div>
        );
      })}
    </div>
  );
};

const TrafficInterface = () => {
  // Responsive viewport tracking
  const [windowWidth, setWindowWidth] = useState(
    typeof window !== 'undefined' ? window.innerWidth : 1200
  );

  useEffect(() => {
    const handleResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  const isTiny = windowWidth < 340;
  const isMobile = windowWidth < 600;
  const isDesktop = windowWidth >= 920;

  // Authentication & Google Authenticator (TOTP MFA) state
  const [user, setUser] = useState(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [authError, setAuthError] = useState("");
  const [authInfo, setAuthInfo] = useState("");

  // Sign-in 2FA Challenge state
  const [mfaResolver, setMfaResolver] = useState(null);
  const [loginOtp, setLoginOtp] = useState("");

  // Enrollment Modal state
  const [showMfaModal, setShowMfaModal] = useState(false);
  const [mfaEnrolled, setMfaEnrolled] = useState(false);
  const [totpSecretObj, setTotpSecretObj] = useState(null);
  const [enrollOtp, setEnrollOtp] = useState("");
  const [reauthPassword, setReauthPassword] = useState("");
  const [needsReauth, setNeedsReauth] = useState(false);
  const [mfaModalMsg, setMfaModalMsg] = useState("");
  const [mfaModalErr, setMfaModalErr] = useState("");

  // Backend Mode ("pi" | "laptop"), Image & Video Upload Test state + Model Version ("v1" = old, "v2" = new)
  const [backendMode, setBackendMode] = useState("pi");
  const [uploadLane, setUploadLane] = useState(1);
  const [modelVersion, setModelVersion] = useState("v1");
  const [uploadedMedia, setUploadedMedia] = useState(null); // { type: 'image' | 'video', url, name }
  const [isAutoStreamingVideo, setIsAutoStreamingVideo] = useState(false);
  const [uploadStatusMsg, setUploadStatusMsg] = useState("");
  const [sentFramesCount, setSentFramesCount] = useState(0);

  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const fileInputRef = useRef(null);

  const [systemStatus, setSystemStatus] = useState({
    road1EV: "NO",
    road2EV: "NO",
    road1EV_ESP: "NO",
    road2EV_ESP: "NO",
    road1EV_green_timer: 0,
    road2EV_green_timer: 0,
    trafficlight1: { red: 0, yellow: 0, green: 0 },
    trafficlight2: { red: 0, yellow: 0, green: 0 },
    last_log: "Connecting to Firebase...",
    last_update: "--:--:--",
    ga_metrics: {
      ev_road: "-",
      g_ev_s: 0,
      g_cross_s: 0,
      cost_j: 0,
      ga_latency_ms: 0
    }
  });

  const [mode, setMode] = useState("automatic");
  const [detectionHistory, setDetectionHistory] = useState([]);

  const [simQueues, setSimQueues] = useState({
    road1_lane1: 4,
    road1_lane2: 3,
    road2_lane4: 8
  });

  useEffect(() => {
    const unsubAuth = onAuthStateChanged(auth, (currentUser) => {
      setUser(currentUser);
      if (currentUser) {
        const factors = multiFactor(currentUser).enrolledFactors || [];
        setMfaEnrolled(factors.length > 0);
      } else {
        setMfaEnrolled(false);
      }
      setAuthLoading(false);
    });
    return () => unsubAuth();
  }, []);

  useEffect(() => {
    if (!user) return;

    const paths = [
      'road1EV', 'road2EV',
      'road1EV_ESP', 'road2EV_ESP',
      'road1EV_green_timer', 'road2EV_green_timer',
      'trafficlight1_red', 'trafficlight1_yellow', 'trafficlight1_green',
      'trafficlight2_red', 'trafficlight2_yellow', 'trafficlight2_green',
      'last_log', 'last_update',
      'ga_metrics', 'mode', 'backend_mode', 'model_version', 'sim_queues', 'detection_history'
    ];

    const unsubscribers = paths.map(path => {
      const dbRef = ref(db, path);
      return onValue(
        dbRef,
        (snapshot) => {
          const value = snapshot.val();
          if (value === null || value === undefined) return;

          if (path === 'mode') {
            setMode(value);
            return;
          }
          if (path === 'backend_mode' && (value === 'pi' || value === 'laptop')) {
            setBackendMode(value);
            return;
          }
          if (path === 'model_version' && (value === 'v1' || value === 'v2')) {
            setModelVersion(value);
            return;
          }
          if (path === 'sim_queues') {
            setSimQueues(prev => ({ ...prev, ...value }));
            return;
          }
          if (path === 'detection_history') {
            const list = Array.isArray(value) ? value : Object.values(value);
            setDetectionHistory(list.filter(Boolean));
            return;
          }

          setSystemStatus(prev => {
            if (path.startsWith('trafficlight1_')) {
              const color = path.split('_')[1];
              return { ...prev, trafficlight1: { ...prev.trafficlight1, [color]: value } };
            } else if (path.startsWith('trafficlight2_')) {
              const color = path.split('_')[1];
              return { ...prev, trafficlight2: { ...prev.trafficlight2, [color]: value } };
            } else {
              return { ...prev, [path]: value };
            }
          });
        },
        (error) => {
          setSystemStatus(prev => ({
            ...prev,
            last_log: `Firebase read error (${path}): ${error.message}`
          }));
        }
      );
    });

    return () => unsubscribers.forEach(unsub => unsub());
  }, [user]);

  // Clean up object URLs on unmount or media change
  useEffect(() => {
    return () => {
      if (uploadedMedia?.url) {
        URL.revokeObjectURL(uploadedMedia.url);
      }
    };
  }, [uploadedMedia]);

  // Auto-stream video frames (1 frame every 1.2s while playing)
  useEffect(() => {
    if (!isAutoStreamingVideo || uploadedMedia?.type !== 'video') return;

    const interval = setInterval(() => {
      const vid = videoRef.current;
      if (vid && !vid.paused && !vid.ended) {
        captureAndSendVideoFrame();
      } else if (vid && vid.ended) {
        setIsAutoStreamingVideo(false);
        setUploadStatusMsg("Video finished. Auto-stream stopped.");
      }
    }, 1200);

    return () => clearInterval(interval);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAutoStreamingVideo, uploadedMedia, uploadLane, modelVersion, backendMode]);

  const handleBackendModeChange = (nextBackend) => {
    setBackendMode(nextBackend);
    set(ref(db, 'backend_mode'), nextBackend);
  };

  const handleModelVersionChange = (nextVersion) => {
    setModelVersion(nextVersion);
    set(ref(db, 'model_version'), nextVersion);
  };

  // Instant Reset button: clears EV states, resets timers, and signals active backend to abort EV countdown
  const handleResetEvTrigger = async () => {
    setIsAutoStreamingVideo(false);
    await update(ref(db, '/'), {
      reset_ev_cycle: Date.now(),
      road1EV: "NO",
      road2EV: "NO",
      road1EV_ESP: "NO",
      road2EV_ESP: "NO",
      road1EV_extension_request: "NO",
      road2EV_extension_request: "NO",
      road1EV_timer: 0,
      road2EV_timer: 0,
      road1EV_green_timer: 0,
      road2EV_green_timer: 0,
      lane1EV: "NO",
      lane2EV: "NO",
      lane4EV: "NO",
      ailane1Ev: "NO",
      ailane2Ev: "NO",
      ailane4Ev: "NO",
      cardLane1: "NO",
      cardLane2: "NO",
      cardLane4: "NO",
      card2Lane1: "NO",
      card2Lane2: "NO",
      card2Lane4: "NO"
    });
    setSystemStatus(prev => ({
      ...prev,
      road1EV: "NO",
      road2EV: "NO",
      road1EV_ESP: "NO",
      road2EV_ESP: "NO",
      road1EV_green_timer: 0,
      road2EV_green_timer: 0
    }));
    setUploadStatusMsg("⚡ Ambulance / EV triggers & timers reset. Ready to test immediately.");
  };

  // Handle Image or Video File Selection
  const handleMediaFileChange = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setIsAutoStreamingVideo(false);
    setSentFramesCount(0);
    setUploadStatusMsg("");

    const isVideo = file.type.startsWith('video/');
    const isImage = file.type.startsWith('image/');

    if (!isVideo && !isImage) {
      setUploadStatusMsg("Please select a valid image (JPG, PNG) or video (MP4, WebM) file.");
      return;
    }

    const objectUrl = URL.createObjectURL(file);
    setUploadedMedia({
      type: isVideo ? 'video' : 'image',
      url: objectUrl,
      name: file.name
    });
  };

  // Compress any HTMLImageElement or HTMLVideoElement to a lightweight JPEG Base64 string
  const encodeElementToBase64 = (sourceEl, srcWidth, srcHeight) => {
    const canvas = canvasRef.current || document.createElement('canvas');
    const targetW = 320;
    const scale = targetW / (srcWidth || 320);
    const targetH = Math.max(180, Math.round((srcHeight || 240) * scale));

    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(sourceEl, 0, 0, targetW, targetH);
    return canvas.toDataURL('image/jpeg', 0.75);
  };

  // Push custom uploaded image/frame to Firebase for Pi 4 or Laptop TFLite inference
  const pushMediaPayloadToFirebase = (base64Data, mediaKind) => {
    const laneKey = uploadLane === 1 ? 'cardLane1' : uploadLane === 2 ? 'cardLane2' : 'cardLane4';
    const payload = {
      id: Date.now(),
      backend_mode: backendMode,
      media_type: mediaKind,
      file_name: uploadedMedia?.name || 'uploaded_media',
      lane: uploadLane,
      model_version: modelVersion,
      image_b64: base64Data,
      timestamp: new Date().toLocaleString(),
      status: 'pending'
    };

    set(ref(db, 'backend_mode'), backendMode);
    set(ref(db, 'model_version'), modelVersion);
    set(ref(db, 'custom_media_test'), payload);
    set(ref(db, laneKey), "CUSTOM_MEDIA");
    setSentFramesCount(prev => prev + 1);
  };

  // Send uploaded static image to active backend
  const handleSendUploadedImage = () => {
    if (!uploadedMedia || uploadedMedia.type !== 'image') return;
    const img = new Image();
    img.onload = () => {
      const b64 = encodeElementToBase64(img, img.naturalWidth, img.naturalHeight);
      pushMediaPayloadToFirebase(b64, 'image');
      setUploadStatusMsg(
        `Sent "${uploadedMedia.name}" to ${backendMode === 'laptop' ? 'Laptop' : 'Pi 4'} TFLite (${modelVersion.toUpperCase()}, Lane ${uploadLane}).`
      );
    };
    img.src = uploadedMedia.url;
  };

  // Capture current frame from uploaded video and send to active backend
  const captureAndSendVideoFrame = () => {
    const vid = videoRef.current;
    if (!vid || uploadedMedia?.type !== 'video') return;
    if (vid.readyState < 2) {
      setUploadStatusMsg("Video is still loading—wait a moment and try again.");
      return;
    }

    const b64 = encodeElementToBase64(vid, vid.videoWidth, vid.videoHeight);
    pushMediaPayloadToFirebase(b64, 'video_frame');
    setUploadStatusMsg(
      `Sent video frame at ${vid.currentTime.toFixed(1)}s to ${backendMode === 'laptop' ? 'Laptop' : 'Pi 4'} TFLite (${modelVersion.toUpperCase()}, Lane ${uploadLane}).`
    );
  };

  const handleClearUploadedMedia = () => {
    setIsAutoStreamingVideo(false);
    setUploadedMedia(null);
    setUploadStatusMsg("");
    setSentFramesCount(0);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  // Step A: Email & Password Login (triggers 2FA challenge if enrolled)
  const handleLogin = async (e) => {
    e.preventDefault();
    setAuthError("");
    setAuthInfo("");
    try {
      await signInWithEmailAndPassword(auth, email.trim(), password);
    } catch (err) {
      if (err.code === "auth/multi-factor-auth-required") {
        const resolver = getMultiFactorResolver(auth, err);
        setMfaResolver(resolver);
        setLoginOtp("");
      } else {
        setAuthError(err.message);
      }
    }
  };

  // Step B: Verify 6-digit Google Authenticator code on Sign-in
  const handleVerifyLoginOtp = async (e) => {
    e.preventDefault();
    setAuthError("");
    if (!mfaResolver) return;
    try {
      const totpHint = mfaResolver.hints.find(
        (h) => h.factorId === TotpMultiFactorGenerator.FACTOR_ID
      ) || mfaResolver.hints[0];

      const assertion = TotpMultiFactorGenerator.assertionForSignIn(
        totpHint.uid,
        loginOtp.trim()
      );
      await mfaResolver.resolveSignIn(assertion);
      setMfaResolver(null);
      setLoginOtp("");
    } catch (err) {
      setAuthError("Invalid or expired 6-digit code. Please try again.");
    }
  };

  // Start Google Authenticator Setup
  const startTotpEnrollment = async () => {
    setMfaModalErr("");
    setMfaModalMsg("");
    setTotpSecretObj(null);
    setEnrollOtp("");
    setNeedsReauth(false);

    if (!auth.currentUser) return;
    await auth.currentUser.reload();

    if (!auth.currentUser.emailVerified) {
      setMfaModalErr("Your email must be verified before enabling Google Authenticator.");
      return;
    }

    try {
      const session = await multiFactor(auth.currentUser).getSession();
      const secret = await TotpMultiFactorGenerator.generateSecret(session);
      setTotpSecretObj(secret);
    } catch (err) {
      if (err.code === "auth/requires-recent-login") {
        setNeedsReauth(true);
        setMfaModalMsg("For security, please confirm your account password first.");
      } else {
        setMfaModalErr(err.message);
      }
    }
  };

  const handleReauthForMfa = async (e) => {
    e.preventDefault();
    setMfaModalErr("");
    try {
      const cred = EmailAuthProvider.credential(auth.currentUser.email, reauthPassword);
      await reauthenticateWithCredential(auth.currentUser, cred);
      setReauthPassword("");
      setNeedsReauth(false);
      await startTotpEnrollment();
    } catch (err) {
      setMfaModalErr("Incorrect password. Please try again.");
    }
  };

  const handleCompleteTotpEnroll = async (e) => {
    e.preventDefault();
    setMfaModalErr("");
    if (!totpSecretObj) return;
    try {
      const assertion = TotpMultiFactorGenerator.assertionForEnrollment(
        totpSecretObj,
        enrollOtp.trim()
      );
      await multiFactor(auth.currentUser).enroll(assertion, "Google Authenticator");
      setMfaEnrolled(true);
      setTotpSecretObj(null);
      setEnrollOtp("");
      setMfaModalMsg("Google Authenticator is now active for your account!");
    } catch (err) {
      setMfaModalErr("Verification failed. Check that your phone's clock is synced and enter the latest 6-digit code.");
    }
  };

  const handleSendVerification = async () => {
    setMfaModalErr("");
    try {
      await sendEmailVerification(auth.currentUser);
      setMfaModalMsg("Verification email sent! Click the link in your inbox, then click 'Generate Secret Key'.");
    } catch (err) {
      setMfaModalErr(err.message);
    }
  };

  const handleUnenrollTotp = async () => {
    setMfaModalErr("");
    try {
      const factors = multiFactor(auth.currentUser).enrolledFactors;
      if (factors.length > 0) {
        await multiFactor(auth.currentUser).unenroll(factors[0]);
        setMfaEnrolled(false);
        setMfaModalMsg("Google Authenticator 2FA has been removed.");
      }
    } catch (err) {
      if (err.code === "auth/requires-recent-login") {
        setNeedsReauth(true);
        setMfaModalMsg("Please confirm your password to disable 2FA.");
      } else {
        setMfaModalErr(err.message);
      }
    }
  };

  const handleLogout = async () => {
    setMfaResolver(null);
    await signOut(auth);
  };

  const handleToggleMode = () => {
    const nextMode = mode === "automatic" ? "manual" : "automatic";
    setMode(nextMode);
    set(ref(db, 'mode'), nextMode);
  };

  const setTrafficLight = (road, color) => {
    const base = `trafficlight${road}_`;
    ['red', 'yellow', 'green'].forEach(c => {
      set(ref(db, base + c), c === color ? 1 : 0);
    });
  };

  const handleQueueChange = (key, val) => {
    const numVal = parseInt(val, 10);
    const updated = { ...simQueues, [key]: numVal };
    setSimQueues(updated);
    set(ref(db, 'sim_queues'), updated);
  };

  const triggerSimulatedEV = (laneKey) => {
    set(ref(db, 'backend_mode'), backendMode);
    set(ref(db, 'model_version'), modelVersion);
    set(ref(db, laneKey), "EV");
  };

  if (authLoading) {
    return (
      <div style={styles.loginPage}>
        <p style={{ color: '#374151', fontSize: '16px' }}>Checking authentication...</p>
      </div>
    );
  }

  // LOGIN SCREEN
  if (!user) {
    return (
      <div style={styles.loginPage}>
        {!mfaResolver ? (
          <form onSubmit={handleLogin} style={styles.loginCard}>
            <h2 style={{ margin: '0 0 6px 0', color: '#111827', textAlign: 'center', fontSize: isMobile ? '20px' : '22px' }}>
              Traffic Control System
            </h2>
            <p style={{ margin: '0 0 20px 0', color: '#6b7280', fontSize: '13px', textAlign: 'center' }}>
              Sign in with your VANET Firebase account
            </p>

            {authError && <div style={styles.errorBox}>{authError}</div>}
            {authInfo && <div style={styles.infoBox}>{authInfo}</div>}

            <div style={{ marginBottom: '12px' }}>
              <label style={styles.label}>Email</label>
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="admin@vanet.com"
                style={styles.input}
              />
            </div>

            <div style={{ marginBottom: '18px' }}>
              <label style={styles.label}>Password</label>
              <input
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                style={styles.input}
              />
            </div>

            <button type="submit" style={styles.loginBtn}>
              Continue
            </button>
          </form>
        ) : (
          <form onSubmit={handleVerifyLoginOtp} style={styles.loginCard}>
            <div style={{ textAlign: 'center', marginBottom: '12px' }}>
              <span style={styles.authBadge}>GOOGLE AUTHENTICATOR 2FA</span>
            </div>
            <h2 style={{ margin: '0 0 6px 0', color: '#111827', textAlign: 'center', fontSize: isMobile ? '20px' : '22px' }}>
              Two-Step Verification
            </h2>
            <p style={{ margin: '0 0 18px 0', color: '#6b7280', fontSize: '13px', textAlign: 'center', wordBreak: 'break-word' }}>
              Open Google Authenticator and enter the 6-digit code for <strong>{email}</strong>
            </p>

            {authError && <div style={styles.errorBox}>{authError}</div>}

            <div style={{ marginBottom: '18px' }}>
              <label style={styles.label}>6-Digit Authenticator Code</label>
              <input
                type="text"
                inputMode="numeric"
                pattern="[0-9]{6}"
                maxLength={6}
                required
                autoFocus
                value={loginOtp}
                onChange={(e) => setLoginOtp(e.target.value.replace(/\D/g, ''))}
                placeholder="123456"
                style={{
                  ...styles.input,
                  textAlign: 'center',
                  fontSize: '22px',
                  letterSpacing: '6px',
                  fontFamily: 'monospace'
                }}
              />
            </div>

            <button type="submit" style={styles.loginBtn}>
              Verify & Sign In
            </button>

            <button
              type="button"
              onClick={() => { setMfaResolver(null); setAuthError(""); }}
              style={styles.backBtn}
            >
              Back to Password Login
            </button>
          </form>
        )}
      </div>
    );
  }

  const road1TotalCars = simQueues.road1_lane1 + simQueues.road1_lane2;
  const road2TotalCars = simQueues.road2_lane4;
  const activeEvRoad = systemStatus.ga_metrics?.ev_road === 2 ? 2 : 1;
  const lEv = activeEvRoad === 1 ? road1TotalCars : road2TotalCars;
  const lCross = activeEvRoad === 1 ? road2TotalCars : road1TotalCars;

  const tTravel = DEFAULT_DIST_M / DEFAULT_SPEED_MPS;
  const tQueue = GA_STARTUP + (lEv / GA_SAT_FLOW);
  const tReq = Math.max(tTravel, tQueue) + GA_SAFETY_BUF;
  const gEvVal = Number(systemStatus.ga_metrics?.g_ev_s) || 0;
  const estDelayEv = gEvVal > 0 ? Math.max(0, tReq - gEvVal) : 0;

  const latestDetection = detectionHistory.length > 0 ? detectionHistory[0] : null;

  const TrafficLightCard = ({ road, lights }) => {
    const timer = road === 1 ? systemStatus.road1EV_green_timer : systemStatus.road2EV_green_timer;
    const evPriority = road === 1 ? systemStatus.road1EV_ESP : systemStatus.road2EV_ESP;
    const totalCars = road === 1 ? road1TotalCars : road2TotalCars;

    return (
      <div style={{
        ...styles.lightCard,
        padding: isMobile ? '14px 10px' : '20px'
      }}>
        <div style={styles.lightCardHeader}>
          <h3 style={{ margin: 0, fontSize: isMobile ? '15px' : '18px', color: '#1f2937' }}>
            Road {road}
          </h3>
          <span style={{
            ...styles.badge,
            fontSize: isMobile ? '10px' : '11px',
            padding: isMobile ? '2px 7px' : '3px 10px',
            backgroundColor: evPriority === 'YES' ? '#dcfce7' : '#f3f4f6',
            color: evPriority === 'YES' ? '#166534' : '#4b5563',
            border: evPriority === 'YES' ? '1px solid #86efac' : '1px solid #d1d5db'
          }}>
            {evPriority === 'YES' ? (isMobile ? 'EV PRIO' : 'EV PRIORITY') : `${totalCars} Cars`}
          </span>
        </div>

        <div style={{
          ...styles.signalHousing,
          width: isMobile ? '66px' : '84px',
          height: isMobile ? '176px' : '220px'
        }}>
          <div style={{
            ...styles.bulb,
            width: isMobile ? '44px' : '56px',
            height: isMobile ? '44px' : '56px',
            backgroundColor: '#ef4444',
            opacity: lights.red ? 1 : 0.25,
            boxShadow: lights.red ? '0 0 18px rgba(239, 68, 68, 0.85)' : 'none'
          }} />
          <div style={{
            ...styles.bulb,
            width: isMobile ? '44px' : '56px',
            height: isMobile ? '44px' : '56px',
            backgroundColor: '#facc15',
            opacity: lights.yellow ? 1 : 0.25,
            boxShadow: lights.yellow ? '0 0 18px rgba(250, 204, 21, 0.85)' : 'none'
          }} />
          <div style={{
            ...styles.bulb,
            width: isMobile ? '44px' : '56px',
            height: isMobile ? '44px' : '56px',
            backgroundColor: '#22c55e',
            opacity: lights.green ? 1 : 0.25,
            boxShadow: lights.green ? '0 0 18px rgba(34, 197, 94, 0.85)' : 'none'
          }} />
        </div>

        <div style={styles.lightStats}>
          <div style={{ ...styles.statRow, fontSize: isMobile ? '12px' : '14px' }}>
            <span style={styles.statLabel}>Green Timer:</span>
            <span style={styles.statValue}>{timer}s</span>
          </div>
          <div style={{ ...styles.statRow, fontSize: isMobile ? '12px' : '14px' }}>
            <span style={styles.statLabel}>EV Priority:</span>
            <span style={{
              ...styles.statValue,
              color: evPriority === 'YES' ? '#15803d' : '#1f2937'
            }}>{evPriority}</span>
          </div>
        </div>

        {mode === 'manual' && (
          <div style={{
            marginTop: '12px',
            display: 'flex',
            gap: isMobile ? '4px' : '6px',
            width: '100%'
          }}>
            {['red', 'yellow', 'green'].map(color => (
              <button
                key={color}
                onClick={() => setTrafficLight(road, color)}
                style={{
                  flex: 1,
                  minWidth: 0,
                  padding: isMobile ? '6px 2px' : '7px 0',
                  borderRadius: '6px',
                  border: '1px solid #9ca3af',
                  cursor: 'pointer',
                  fontWeight: 'bold',
                  fontSize: isMobile ? '9px' : '11px',
                  backgroundColor: color === 'red' ? '#ef4444' : color === 'yellow' ? '#facc15' : '#22c55e',
                  color: color === 'yellow' ? '#111827' : '#ffffff'
                }}
              >
                {color.toUpperCase()}
              </button>
            ))}
          </div>
        )}
      </div>
    );
  };

  return (
    <div style={{
      ...styles.page,
      padding: isMobile ? '12px' : '24px'
    }}>
      <canvas ref={canvasRef} style={{ display: 'none' }} />

      <div style={styles.container}>
        {/* Top Header */}
        <header style={styles.header}>
          <div style={{ minWidth: 0 }}>
            <h1 style={{ margin: 0, fontSize: isMobile ? '21px' : '26px', color: '#1f2937' }}>
              Traffic Control System
            </h1>
            <p style={{ margin: '4px 0 0', fontSize: isMobile ? '12px' : '13px', color: '#6b7280' }}>
              MobileNetV2 INT8 TFLite + Constrained Multi-Objective GA
            </p>
          </div>

          <div style={{
            display: 'flex',
            alignItems: 'center',
            gap: isMobile ? '8px' : '10px',
            flexWrap: 'wrap',
            width: isMobile ? '100%' : 'auto'
          }}>
            <button
              onClick={handleResetEvTrigger}
              style={{
                ...styles.resetBtn,
                padding: isMobile ? '8px 12px' : '10px 15px',
                fontSize: isMobile ? '12px' : '13px'
              }}
            >
              ⚡ Reset EV & Lights
            </button>

            <button
              onClick={handleToggleMode}
              style={{
                ...styles.modeBtn,
                padding: isMobile ? '8px 14px' : '10px 18px',
                fontSize: isMobile ? '13px' : '14px',
                backgroundColor: mode === 'automatic' ? '#4CAF50' : '#f39c12'
              }}
            >
              Toggle Mode
            </button>
            <span style={{
              fontSize: isMobile ? '14px' : '15px',
              fontWeight: 'bold',
              color: mode === 'automatic' ? '#4CAF50' : '#f39c12'
            }}>
              {mode === 'automatic' ? 'Automatic Mode' : 'Manual Mode'}
            </span>

            <button
              onClick={() => {
                setShowMfaModal(true);
                if (!mfaEnrolled) startTotpEnrollment();
              }}
              style={{
                ...styles.mfaBtn,
                padding: isMobile ? '8px 12px' : '10px 14px',
                fontSize: isMobile ? '12px' : '13px',
                backgroundColor: mfaEnrolled ? '#dcfce7' : '#e0f2fe',
                color: mfaEnrolled ? '#166534' : '#0369a1',
                border: mfaEnrolled ? '1px solid #86efac' : '1px solid #7dd3fc'
              }}
            >
              {mfaEnrolled ? '🔐 2FA Active' : '🔑 Setup Google Authenticator'}
            </button>

            <button
              onClick={handleLogout}
              style={{
                ...styles.logoutBtn,
                padding: isMobile ? '8px 14px' : '10px 16px',
                fontSize: isMobile ? '13px' : '14px'
              }}
            >
              Logout
            </button>
          </div>
        </header>

        {/* Google Authenticator Modal */}
        {showMfaModal && (
          <div style={styles.modalBackdrop}>
            <div style={styles.modalCard}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
                <h3 style={{ margin: 0, color: '#111827', fontSize: '17px' }}>Google Authenticator (2FA)</h3>
                <button
                  onClick={() => setShowMfaModal(false)}
                  style={{ border: 'none', background: 'transparent', fontSize: '18px', cursor: 'pointer' }}
                >
                  ✕
                </button>
              </div>

              {mfaModalErr && <div style={styles.errorBox}>{mfaModalErr}</div>}
              {mfaModalMsg && <div style={styles.infoBox}>{mfaModalMsg}</div>}

              {!user.emailVerified && (
                <div style={{ marginBottom: '12px' }}>
                  <button onClick={handleSendVerification} style={{ ...styles.simBtn, width: '100%' }}>
                    Send Verification Email to {user.email}
                  </button>
                </div>
              )}

              {needsReauth && (
                <form onSubmit={handleReauthForMfa} style={{ marginBottom: '12px' }}>
                  <label style={styles.label}>Confirm Account Password</label>
                  <input
                    type="password"
                    required
                    value={reauthPassword}
                    onChange={(e) => setReauthPassword(e.target.value)}
                    placeholder="Enter password"
                    style={styles.input}
                  />
                  <button type="submit" style={{ ...styles.loginBtn, marginTop: '10px' }}>
                    Confirm Password
                  </button>
                </form>
              )}

              {mfaEnrolled && !totpSecretObj && !needsReauth && (
                <div>
                  <p style={{ fontSize: '13px', color: '#374151', wordBreak: 'break-word' }}>
                    Google Authenticator is currently protecting <strong>{user.email}</strong>.
                  </p>
                  <button
                    onClick={handleUnenrollTotp}
                    style={{ ...styles.logoutBtn, width: '100%', marginTop: '8px' }}
                  >
                    Disable Google Authenticator
                  </button>
                </div>
              )}

              {!mfaEnrolled && totpSecretObj && (
                <form onSubmit={handleCompleteTotpEnroll}>
                  <p style={{ fontSize: '13px', color: '#374151', marginTop: 0 }}>
                    1. Open <strong>Google Authenticator</strong> on your phone, tap <strong>+</strong> → <strong>Enter a setup key</strong>, and paste this secret key:
                  </p>

                  <div style={styles.secretBox}>
                    <code style={{ fontSize: '13px', fontWeight: 'bold', wordBreak: 'break-all' }}>
                      {totpSecretObj.secretKey}
                    </code>
                    <button
                      type="button"
                      onClick={() => navigator.clipboard.writeText(totpSecretObj.secretKey)}
                      style={styles.copyBtn}
                    >
                      Copy
                    </button>
                  </div>

                  <p style={{ fontSize: '13px', color: '#374151' }}>
                    2. Enter the 6-digit code shown in Google Authenticator:
                  </p>

                  <input
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]{6}"
                    maxLength={6}
                    required
                    value={enrollOtp}
                    onChange={(e) => setEnrollOtp(e.target.value.replace(/\D/g, ''))}
                    placeholder="123456"
                    style={{
                      ...styles.input,
                      textAlign: 'center',
                      fontSize: '20px',
                      letterSpacing: '5px',
                      fontFamily: 'monospace',
                      marginBottom: '12px'
                    }}
                  />

                  <button type="submit" style={styles.loginBtn}>
                    Verify & Enable Google Authenticator
                  </button>
                </form>
              )}

              {!mfaEnrolled && !totpSecretObj && !needsReauth && user.emailVerified && (
                <button onClick={startTotpEnrollment} style={styles.loginBtn}>
                  Generate Authenticator Secret Key
                </button>
              )}
            </div>
          </div>
        )}

        {/* Main Responsive Layout */}
        <div style={{
          ...styles.mainGrid,
          gridTemplateColumns: isDesktop ? '1fr 1fr' : '1fr',
          gap: isMobile ? '16px' : '24px'
        }}>
          {/* LEFT COLUMN: Traffic Lights, System Status & AI Vision Detection + Image/Video Upload */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: isMobile ? '16px' : '20px', minWidth: 0 }}>
            <div style={{
              ...styles.lightsRow,
              gridTemplateColumns: isTiny ? '1fr' : '1fr 1fr',
              gap: isMobile ? '10px' : '20px'
            }}>
              <TrafficLightCard road={1} lights={systemStatus.trafficlight1} />
              <TrafficLightCard road={2} lights={systemStatus.trafficlight2} />
            </div>

            {/* System Status */}
            <div style={{ ...styles.panel, padding: isMobile ? '14px' : '20px' }}>
              <h2 style={styles.panelTitle}>System Status</h2>
              <p style={styles.statusLine}>
                <strong>Last Update:</strong> {systemStatus.last_update}
              </p>
              <p style={styles.statusLine}>
                <strong>Last Log:</strong> {systemStatus.last_log}
              </p>

              <div style={{ display: 'flex', gap: '8px', marginTop: '12px', flexWrap: 'wrap' }}>
                <div style={{
                  ...styles.evPill,
                  flex: isMobile ? '1 1 100%' : '0 1 auto',
                  backgroundColor: systemStatus.road1EV === 'YES' ? '#fee2e2' : '#e5e7eb',
                  color: systemStatus.road1EV === 'YES' ? '#b91c1c' : '#1f2937',
                  fontWeight: systemStatus.road1EV === 'YES' ? 'bold' : 'normal'
                }}>
                  Road 1 EV Detected: {systemStatus.road1EV}
                </div>
                <div style={{
                  ...styles.evPill,
                  flex: isMobile ? '1 1 100%' : '0 1 auto',
                  backgroundColor: systemStatus.road2EV === 'YES' ? '#fee2e2' : '#e5e7eb',
                  color: systemStatus.road2EV === 'YES' ? '#b91c1c' : '#1f2937',
                  fontWeight: systemStatus.road2EV === 'YES' ? 'bold' : 'normal'
                }}>
                  Road 2 EV Detected: {systemStatus.road2EV}
                </div>
              </div>
            </div>

            {/* AI Vision Detection + Custom Image & Video Upload Tester */}
            <div style={{ ...styles.panel, padding: isMobile ? '14px' : '20px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px', flexWrap: 'wrap', gap: '6px' }}>
                <h2 style={{ ...styles.panelTitle, margin: 0 }}>
                  AI Vision Detection ({backendMode === 'laptop' ? 'Laptop Backend' : 'Pi 4 TFLite'})
                </h2>
                <span style={styles.gaBadge}>
                  {backendMode === 'laptop' ? 'Laptop Mode' : 'Pi Mode'} | {modelVersion === 'v2' ? 'Model v2 (New)' : 'Model v1 (Old)'}
                </span>
              </div>

              {/* Upload Image or Video Box */}
              <div style={styles.uploadBox}>
                <div style={{ fontSize: '13px', fontWeight: 'bold', color: '#111827', marginBottom: '8px' }}>
                  Upload Image or Video to Test AI Detection
                </div>

                <div style={{
                  display: 'grid',
                  gridTemplateColumns: isMobile ? '1fr' : 'repeat(2, minmax(0, 1fr))',
                  gap: '8px',
                  alignItems: 'center'
                }}>
                  <select
                    style={styles.select}
                    value={backendMode}
                    onChange={(e) => handleBackendModeChange(e.target.value)}
                  >
                    <option value="pi">Pi Mode (Pi 4)</option>
                    <option value="laptop">Laptop Mode</option>
                  </select>

                  <select
                    style={styles.select}
                    value={uploadLane}
                    onChange={(e) => setUploadLane(Number(e.target.value))}
                  >
                    <option value={1}>Road 1 — Lane 1</option>
                    <option value={2}>Road 1 — Lane 2</option>
                    <option value={4}>Road 2 — Lane 4</option>
                  </select>

                  <select
                    style={styles.select}
                    value={modelVersion}
                    onChange={(e) => handleModelVersionChange(e.target.value)}
                  >
                    <option value="v1">Model v1 (Image Detection)</option>
                    <option value="v2">Model v2 (Object Detection)</option>
                  </select>

                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*,video/*"
                    onChange={handleMediaFileChange}
                    style={styles.fileInput}
                  />
                </div>

                {/* Preview & Test Buttons for Uploaded Image or Video */}
                {uploadedMedia && (
                  <div style={{ marginTop: '12px' }}>
                    {uploadedMedia.type === 'image' ? (
                      <div>
                        <img
                          src={uploadedMedia.url}
                          alt="Uploaded Test"
                          style={styles.uploadedMediaPreview}
                        />
                        <div style={{ display: 'flex', gap: '8px', marginTop: '8px', flexWrap: 'wrap' }}>
                          <button
                            type="button"
                            onClick={handleSendUploadedImage}
                            style={{ ...styles.simBtn, flex: 1 }}
                          >
                            📤 Send Image to {backendMode === 'laptop' ? 'Laptop' : 'Pi 4'} TFLite ({modelVersion.toUpperCase()})
                          </button>
                          <button
                            type="button"
                            onClick={handleClearUploadedMedia}
                            style={styles.carBtn}
                          >
                            Clear
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div>
                        <video
                          ref={videoRef}
                          src={uploadedMedia.url}
                          controls
                          playsInline
                          muted
                          onPause={() => setIsAutoStreamingVideo(false)}
                          style={styles.uploadedMediaPreview}
                        />
                        <div style={{
                          display: 'grid',
                          gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr auto',
                          gap: '8px',
                          marginTop: '8px'
                        }}>
                          <button
                            type="button"
                            onClick={captureAndSendVideoFrame}
                            style={styles.simBtn}
                          >
                            📸 Test Current Frame ({modelVersion.toUpperCase()})
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              const next = !isAutoStreamingVideo;
                              setIsAutoStreamingVideo(next);
                              if (next && videoRef.current?.paused) {
                                videoRef.current.play();
                              }
                            }}
                            style={{
                              ...styles.simBtn,
                              backgroundColor: isAutoStreamingVideo ? '#dc2626' : '#059669',
                              borderColor: isAutoStreamingVideo ? '#b91c1c' : '#047857'
                            }}
                          >
                            {isAutoStreamingVideo ? '⏹ Stop Video Stream' : '▶ Auto-Test Video (1 FPS)'}
                          </button>
                          <button
                            type="button"
                            onClick={handleClearUploadedMedia}
                            style={styles.carBtn}
                          >
                            Clear
                          </button>
                        </div>
                      </div>
                    )}

                    {uploadStatusMsg && (
                      <div style={{
                        marginTop: '8px',
                        fontSize: '12px',
                        color: '#166534',
                        backgroundColor: '#dcfce7',
                        border: '1px solid #86efac',
                        borderRadius: '6px',
                        padding: '6px 10px'
                      }}>
                        {uploadStatusMsg} {sentFramesCount > 0 ? `(Frames sent: ${sentFramesCount})` : ''}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Latest Classified Output from Pi 4 / Laptop */}
              {latestDetection ? (
                <div style={{ marginTop: '12px' }}>
                  <div style={styles.aiResultCard}>
                    {latestDetection.image_b64 && (
                      <BoundedDetectionImage
                        src={latestDetection.image_b64}
                        alt="Latest AI Trigger Frame"
                        boxes={latestDetection.boxes}
                        wrapperStyle={{
                          width: isMobile ? '100%' : '150px',
                          height: isMobile ? '165px' : '110px',
                          borderRadius: '8px',
                          overflow: 'visible'
                        }}
                        style={{
                          ...styles.aiPreviewImg,
                          width: '100%',
                          height: '100%'
                        }}
                      />
                    )}
                    <div style={{ flex: 1, minWidth: 0, width: isMobile ? '100%' : 'auto' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px', gap: '8px' }}>
                        <span style={{ fontSize: '13px', fontWeight: 'bold', color: '#374151', wordBreak: 'break-word' }}>
                          Lane {latestDetection.lane} ({latestDetection.image_name || 'Frame'})
                        </span>
                        <span style={{
                          padding: '3px 10px',
                          borderRadius: '999px',
                          fontSize: '12px',
                          fontWeight: 'bold',
                          whiteSpace: 'nowrap',
                          backgroundColor: latestDetection.ev_detected === 'YES' ? '#dcfce7' : '#fee2e2',
                          color: latestDetection.ev_detected === 'YES' ? '#166534' : '#b91c1c',
                          border: latestDetection.ev_detected === 'YES' ? '1px solid #86efac' : '1px solid #fca5a5'
                        }}>
                          EV: {latestDetection.ev_detected}
                        </span>
                      </div>

                      <div style={styles.aiMetaGrid}>
                        <div><strong>Confidence:</strong> {latestDetection.accuracy}</div>
                        <div><strong>Latency:</strong> {latestDetection.latency}</div>
                        <div style={{ gridColumn: '1 / -1', color: '#4b5563', fontSize: '12px' }}>
                          <strong>Model:</strong> {latestDetection.model || modelVersion.toUpperCase()}
                        </div>
                        {Array.isArray(latestDetection.boxes) && latestDetection.boxes.length > 0 && (
                          <div style={{ gridColumn: '1 / -1', color: '#1f2937', fontSize: '12px' }}>
                            <strong>Boxes ({latestDetection.boxes.length}):</strong>{' '}
                            {latestDetection.boxes
                              .map(b => `${b.label || 'Obj'} (${((b.score <= 1 ? b.score * 100 : b.score) || 0).toFixed(1)}%)`)
                              .join(', ')}
                          </div>
                        )}
                        <div style={{ gridColumn: '1 / -1', color: '#6b7280', fontSize: '12px' }}>
                          <strong>Time:</strong> {latestDetection.timestamp}
                        </div>
                      </div>
                    </div>
                  </div>

                  {detectionHistory.length > 1 && (
                    <div style={{ marginTop: '12px' }}>
                      <div style={{ fontSize: '12px', fontWeight: 'bold', color: '#4b5563', marginBottom: '6px' }}>
                        Recent Triggers ({detectionHistory.length}):
                      </div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                        {detectionHistory.slice(1, 5).map((item, idx) => (
                          <div key={item.id || idx} style={styles.historyRow}>
                            <span>
                              <strong>Lane {item.lane}</strong> • {item.model_version ? item.model_version.toUpperCase() : ''} • {item.accuracy} • {item.latency}
                              {Array.isArray(item.boxes) && item.boxes.length > 0 ? ` • ${item.boxes.length} box(es)` : ''}
                            </span>
                            <span style={{
                              fontWeight: 'bold',
                              color: item.ev_detected === 'YES' ? '#15803d' : '#dc2626'
                            }}>
                              {item.ev_detected} ({item.timestamp.split(' ')[1] || item.timestamp})
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <div style={{ ...styles.emptyBox, marginTop: '12px' }}>
                  No AI detection image triggered yet. Select <strong>Pi Mode</strong> or <strong>Laptop Mode</strong>, choose <strong>Model v1</strong> or <strong>Model v2</strong>, upload an image/video above, or tap <strong>Test EV Lane 1 / 2 / 4</strong> to run TFLite inference.
                </div>
              )}
            </div>
          </div>

          {/* RIGHT COLUMN: Queue Simulator + GA Calculation */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: isMobile ? '16px' : '20px', minWidth: 0 }}>
            {/* 1. Traffic Queue Simulator */}
            <div style={{ ...styles.panel, padding: isMobile ? '14px' : '20px' }}>
              <h2 style={styles.panelTitle}>Traffic Queue Simulator (GA Input)</h2>
              <p style={styles.panelSub}>
                Select vehicle count per lane to simulate queue demand for the Genetic Algorithm.
              </p>

              <div style={{
                ...styles.selectGrid,
                gridTemplateColumns: isTiny ? '1fr' : 'repeat(3, 1fr)',
                gap: isMobile ? '8px' : '12px'
              }}>
                <div style={styles.selectGroup}>
                  <label style={{ ...styles.label, fontSize: isMobile ? '11px' : '12px' }}>Road 1 — Lane 1</label>
                  <select
                    style={styles.select}
                    value={simQueues.road1_lane1}
                    onChange={(e) => handleQueueChange('road1_lane1', e.target.value)}
                  >
                    {CAR_OPTIONS.map(n => (
                      <option key={n} value={n}>{n} {n === 1 ? 'Car' : 'Cars'}</option>
                    ))}
                  </select>
                </div>

                <div style={styles.selectGroup}>
                  <label style={{ ...styles.label, fontSize: isMobile ? '11px' : '12px' }}>Road 1 — Lane 2</label>
                  <select
                    style={styles.select}
                    value={simQueues.road1_lane2}
                    onChange={(e) => handleQueueChange('road1_lane2', e.target.value)}
                  >
                    {CAR_OPTIONS.map(n => (
                      <option key={n} value={n}>{n} {n === 1 ? 'Car' : 'Cars'}</option>
                    ))}
                  </select>
                </div>

                <div style={styles.selectGroup}>
                  <label style={{ ...styles.label, fontSize: isMobile ? '11px' : '12px' }}>Road 2 — Lane 4</label>
                  <select
                    style={styles.select}
                    value={simQueues.road2_lane4}
                    onChange={(e) => handleQueueChange('road2_lane4', e.target.value)}
                  >
                    {CAR_OPTIONS.map(n => (
                      <option key={n} value={n}>{n} {n === 1 ? 'Car' : 'Cars'}</option>
                    ))}
                  </select>
                </div>
              </div>

              <div style={{
                ...styles.queueSummary,
                flexDirection: isTiny ? 'column' : 'row',
                gap: '6px'
              }}>
                <span>Road 1 Total (L1 + L2): <strong>{road1TotalCars} cars</strong></span>
                <span>Road 2 Total (L4): <strong>{road2TotalCars} cars</strong></span>
              </div>

              <div style={{
                marginTop: '14px',
                display: 'grid',
                gridTemplateColumns: isMobile ? '1fr' : 'repeat(2, 1fr)',
                gap: '8px'
              }}>
                <button style={styles.simBtn} onClick={() => triggerSimulatedEV('cardLane1')}>
                  🚑 Test EV Lane 1 (Road 1)
                </button>
                <button style={styles.simBtn} onClick={() => triggerSimulatedEV('cardLane2')}>
                  🚑 Test EV Lane 2 (Road 1)
                </button>
                <button style={styles.simBtn} onClick={() => triggerSimulatedEV('cardLane4')}>
                  🚑 Test EV Lane 4 (Road 2)
                </button>
                <button style={styles.carBtn} onClick={() => triggerSimulatedEV('card2Lane1')}>
                  🚗 Test Normal Car (Reject)
                </button>
              </div>
            </div>

            {/* 2. Live CARLA-GA Calculation Panel */}
            <div style={{ ...styles.panel, padding: isMobile ? '14px' : '20px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
                <h2 style={{ ...styles.panelTitle, margin: 0 }}>Evolutionary GA Calculation</h2>
                <span style={styles.gaBadge}>Pop=25 | Gen=20 | C_max=120s</span>
              </div>

              <div style={{
                ...styles.metricsGrid,
                gridTemplateColumns: isMobile ? 'repeat(2, 1fr)' : 'repeat(4, 1fr)'
              }}>
                <div style={styles.metricCard}>
                  <div style={styles.metricLabel}>Optimal G_EV</div>
                  <div style={{ ...styles.metricVal, color: '#15803d' }}>
                    {systemStatus.ga_metrics?.g_ev_s || 0}s
                  </div>
                </div>
                <div style={styles.metricCard}>
                  <div style={styles.metricLabel}>Optimal G_Cross</div>
                  <div style={{ ...styles.metricVal, color: '#0369a1' }}>
                    {systemStatus.ga_metrics?.g_cross_s || 0}s
                  </div>
                </div>
                <div style={styles.metricCard}>
                  <div style={styles.metricLabel}>Min Cost (J)</div>
                  <div style={{ ...styles.metricVal, color: '#b45309' }}>
                    {Number(systemStatus.ga_metrics?.cost_j || 0).toFixed(4)}
                  </div>
                </div>
                <div style={styles.metricCard}>
                  <div style={styles.metricLabel}>GA Compute</div>
                  <div style={{ ...styles.metricVal, color: '#6d28d9' }}>
                    {systemStatus.ga_metrics?.ga_latency_ms || 0} ms
                  </div>
                </div>
              </div>

              <div style={styles.formulaBox}>
                <div style={{ color: '#4b5563', marginBottom: '6px', fontWeight: 'bold' }}>
                  Multi-Objective Cost Function (w1={GA_W1}, w2={GA_W2}):
                </div>
                <div style={{
                  color: '#111827',
                  fontFamily: 'monospace',
                  fontSize: isMobile ? '11px' : '12px',
                  overflowWrap: 'anywhere'
                }}>
                  J = 0.85·(D_EV / 120) + 0.15·(L_EV/(0.55·G_EV) + L_Cr/(0.55·G_Cr))
                </div>
                <div style={styles.formulaMeta}>
                  <span>Active EV Road: <strong>Road {systemStatus.ga_metrics?.ev_road ?? '-'}</strong></span>
                  <span>L_EV: <strong>{lEv}</strong> | L_Cross: <strong>{lCross}</strong></span>
                  <span>t_req: <strong>{tReq.toFixed(1)}s</strong> | D_EV: <strong>{estDelayEv.toFixed(1)}s</strong></span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

// --- Mobile-First White & Light-Gray Theme Styles ---
const styles = {
  loginPage: {
    minHeight: '100vh',
    width: '100%',
    boxSizing: 'border-box',
    backgroundColor: '#f5f5f5',
    display: 'flex',
    justifyContent: 'center',
    alignItems: 'center',
    fontFamily: "Arial, 'Segoe UI', sans-serif",
    padding: '16px'
  },
  loginCard: {
    width: '100%',
    maxWidth: '390px',
    boxSizing: 'border-box',
    backgroundColor: '#ffffff',
    padding: '24px',
    borderRadius: '12px',
    border: '1px solid #d1d5db',
    boxShadow: '0 4px 12px rgba(0, 0, 0, 0.06)'
  },
  authBadge: {
    padding: '4px 10px',
    borderRadius: '999px',
    backgroundColor: '#e0f2fe',
    color: '#0369a1',
    border: '1px solid #7dd3fc',
    fontSize: '11px',
    fontWeight: 'bold'
  },
  input: {
    width: '100%',
    boxSizing: 'border-box',
    marginTop: '6px',
    padding: '10px 12px',
    borderRadius: '6px',
    border: '1px solid #d1d5db',
    fontSize: '15px'
  },
  loginBtn: {
    width: '100%',
    boxSizing: 'border-box',
    padding: '11px',
    borderRadius: '6px',
    border: 'none',
    backgroundColor: '#4CAF50',
    color: '#ffffff',
    fontWeight: 'bold',
    fontSize: '15px',
    cursor: 'pointer'
  },
  backBtn: {
    width: '100%',
    boxSizing: 'border-box',
    marginTop: '10px',
    padding: '9px',
    borderRadius: '6px',
    border: '1px solid #d1d5db',
    backgroundColor: '#f9fafb',
    color: '#374151',
    fontSize: '13px',
    cursor: 'pointer'
  },
  errorBox: {
    marginBottom: '14px',
    padding: '10px',
    borderRadius: '6px',
    backgroundColor: '#fee2e2',
    color: '#b91c1c',
    fontSize: '12px',
    wordBreak: 'break-word'
  },
  infoBox: {
    marginBottom: '14px',
    padding: '10px',
    borderRadius: '6px',
    backgroundColor: '#dcfce7',
    color: '#166534',
    fontSize: '12px',
    wordBreak: 'break-word'
  },
  modalBackdrop: {
    position: 'fixed',
    inset: 0,
    backgroundColor: 'rgba(17, 24, 39, 0.45)',
    display: 'flex',
    justifyContent: 'center',
    alignItems: 'center',
    zIndex: 1000,
    padding: '14px'
  },
  modalCard: {
    width: '100%',
    maxWidth: '420px',
    maxHeight: '90vh',
    overflowY: 'auto',
    boxSizing: 'border-box',
    backgroundColor: '#ffffff',
    borderRadius: '12px',
    border: '1px solid #d1d5db',
    padding: '20px',
    boxShadow: '0 10px 25px rgba(0, 0, 0, 0.15)'
  },
  secretBox: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: '8px',
    backgroundColor: '#f3f4f6',
    border: '1px solid #d1d5db',
    borderRadius: '8px',
    padding: '10px 12px',
    marginBottom: '12px'
  },
  copyBtn: {
    padding: '6px 10px',
    borderRadius: '6px',
    border: '1px solid #9ca3af',
    backgroundColor: '#ffffff',
    fontSize: '12px',
    fontWeight: 'bold',
    cursor: 'pointer',
    flexShrink: 0
  },
  page: {
    minHeight: '100vh',
    width: '100%',
    boxSizing: 'border-box',
    overflowX: 'hidden',
    backgroundColor: '#ffffff',
    color: '#1f2937',
    fontFamily: "Arial, 'Segoe UI', sans-serif"
  },
  container: {
    width: '100%',
    maxWidth: '1240px',
    margin: '0 auto',
    boxSizing: 'border-box'
  },
  header: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: '12px',
    paddingBottom: '16px',
    marginBottom: '20px',
    borderBottom: '1px solid #e5e7eb'
  },
  resetBtn: {
    borderRadius: '6px',
    border: '1px solid #b91c1c',
    backgroundColor: '#dc2626',
    color: '#ffffff',
    fontWeight: 'bold',
    cursor: 'pointer'
  },
  modeBtn: {
    borderRadius: '6px',
    border: 'none',
    color: '#ffffff',
    fontWeight: 'bold',
    cursor: 'pointer'
  },
  mfaBtn: {
    borderRadius: '6px',
    fontWeight: 'bold',
    cursor: 'pointer'
  },
  logoutBtn: {
    borderRadius: '6px',
    border: 'none',
    backgroundColor: '#ef4444',
    color: '#ffffff',
    fontWeight: 'bold',
    cursor: 'pointer'
  },
  mainGrid: {
    display: 'grid',
    alignItems: 'start',
    width: '100%'
  },
  lightsRow: {
    display: 'grid',
    width: '100%'
  },
  lightCard: {
    minWidth: 0,
    boxSizing: 'border-box',
    backgroundColor: '#ffffff',
    border: '1px solid #d1d5db',
    borderRadius: '12px',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    boxShadow: '0 1px 3px rgba(0, 0, 0, 0.05)'
  },
  lightCardHeader: {
    width: '100%',
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: '4px',
    marginBottom: '14px'
  },
  badge: {
    borderRadius: '999px',
    fontWeight: 'bold',
    whiteSpace: 'nowrap'
  },
  signalHousing: {
    backgroundColor: '#333333',
    borderRadius: '12px',
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'space-around',
    alignItems: 'center',
    padding: '8px 0'
  },
  bulb: {
    borderRadius: '50%',
    border: '2px solid #111827',
    transition: 'all 0.2s ease'
  },
  lightStats: {
    width: '100%',
    marginTop: '12px',
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
    textAlign: 'center'
  },
  statRow: {
    display: 'flex',
    justifyContent: 'center',
    gap: '4px',
    padding: '2px 0'
  },
  statLabel: { color: '#374151' },
  statValue: { fontWeight: 'bold', color: '#111827' },
  panel: {
    minWidth: 0,
    boxSizing: 'border-box',
    backgroundColor: '#f5f5f5',
    border: '1px solid #e5e7eb',
    borderRadius: '12px'
  },
  panelTitle: {
    margin: '0 0 10px 0',
    fontSize: '17px',
    color: '#111827'
  },
  panelSub: {
    margin: '0 0 14px 0',
    fontSize: '13px',
    color: '#4b5563'
  },
  statusLine: {
    margin: '6px 0',
    fontSize: '13px',
    color: '#1f2937',
    wordBreak: 'break-word'
  },
  evPill: {
    boxSizing: 'border-box',
    padding: '8px 12px',
    borderRadius: '6px',
    fontSize: '13px',
    border: '1px solid #d1d5db'
  },
  uploadBox: {
    backgroundColor: '#ffffff',
    border: '1px solid #d1d5db',
    borderRadius: '10px',
    padding: '12px'
  },
  fileInput: {
    width: '100%',
    minWidth: 0,
    boxSizing: 'border-box',
    padding: '6px 8px',
    borderRadius: '6px',
    border: '1px solid #d1d5db',
    backgroundColor: '#f9fafb',
    fontSize: '12px',
    color: '#374151'
  },
  uploadedMediaPreview: {
    width: '100%',
    maxHeight: '220px',
    objectFit: 'contain',
    backgroundColor: '#111827',
    borderRadius: '8px',
    border: '1px solid #d1d5db',
    display: 'block'
  },
  aiResultCard: {
    backgroundColor: '#ffffff',
    border: '1px solid #d1d5db',
    borderRadius: '10px',
    padding: '12px',
    display: 'flex',
    gap: '12px',
    alignItems: 'center',
    flexWrap: 'wrap'
  },
  aiPreviewImg: {
    objectFit: 'cover',
    borderRadius: '8px',
    border: '1px solid #d1d5db'
  },
  aiMetaGrid: {
    display: 'grid',
    gridTemplateColumns: '1fr 1fr',
    gap: '6px',
    fontSize: '13px',
    color: '#1f2937'
  },
  historyRow: {
    backgroundColor: '#ffffff',
    border: '1px solid #e5e7eb',
    borderRadius: '6px',
    padding: '6px 10px',
    display: 'flex',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: '4px',
    fontSize: '12px',
    color: '#374151'
  },
  emptyBox: {
    backgroundColor: '#ffffff',
    border: '1px dashed #d1d5db',
    borderRadius: '8px',
    padding: '14px',
    fontSize: '13px',
    color: '#6b7280',
    textAlign: 'center'
  },
  selectGrid: {
    display: 'grid',
    width: '100%'
  },
  selectGroup: {
    minWidth: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: '6px'
  },
  label: {
    color: '#374151',
    fontWeight: 'bold'
  },
  select: {
    width: '100%',
    minWidth: 0,
    boxSizing: 'border-box',
    padding: '8px 8px',
    borderRadius: '6px',
    backgroundColor: '#ffffff',
    color: '#111827',
    border: '1px solid #d1d5db',
    fontSize: '13px',
    cursor: 'pointer'
  },
  queueSummary: {
    marginTop: '12px',
    padding: '10px 12px',
    backgroundColor: '#ffffff',
    border: '1px solid #e5e7eb',
    borderRadius: '8px',
    display: 'flex',
    justifyContent: 'space-between',
    fontSize: '13px',
    color: '#374151'
  },
  simBtn: {
    padding: '10px 8px',
    borderRadius: '6px',
    border: '1px solid #2563eb',
    backgroundColor: '#3b82f6',
    color: '#ffffff',
    fontSize: '12px',
    fontWeight: 'bold',
    cursor: 'pointer'
  },
  carBtn: {
    padding: '10px 8px',
    borderRadius: '6px',
    border: '1px solid #4b5563',
    backgroundColor: '#6b7280',
    color: '#ffffff',
    fontSize: '12px',
    fontWeight: 'bold',
    cursor: 'pointer'
  },
  gaBadge: {
    fontSize: '11px',
    padding: '4px 8px',
    borderRadius: '6px',
    backgroundColor: '#ffffff',
    border: '1px solid #d1d5db',
    color: '#374151',
    fontFamily: 'monospace'
  },
  metricsGrid: {
    display: 'grid',
    gap: '10px',
    marginTop: '12px'
  },
  metricCard: {
    minWidth: 0,
    backgroundColor: '#ffffff',
    borderRadius: '8px',
    padding: '12px 8px',
    textAlign: 'center',
    border: '1px solid #d1d5db'
  },
  metricLabel: {
    fontSize: '11px',
    color: '#6b7280',
    marginBottom: '4px'
  },
  metricVal: {
    fontSize: '18px',
    fontWeight: 'bold'
  },
  formulaBox: {
    marginTop: '14px',
    padding: '12px',
    backgroundColor: '#ffffff',
    borderRadius: '8px',
    border: '1px solid #d1d5db',
    fontSize: '12px'
  },
  formulaMeta: {
    marginTop: '10px',
    paddingTop: '8px',
    borderTop: '1px solid #e5e7eb',
    display: 'flex',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: '8px',
    color: '#374151'
  }
};

export default TrafficInterface;
