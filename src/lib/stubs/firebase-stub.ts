// No-op stub aliased in place of firebase/* packages during CN region builds (VITE_APP_REGION=cn)
// so the Firebase SDK is completely excluded from the CN bundle.

const disabledError = (name: string): Error =>
  new Error(`Firebase API "${name}" is disabled in CN builds.`);

// firebase/app
export const initializeApp = () => null;

// firebase/auth
export const getAuth = () => null;
export class GoogleAuthProvider {}
export const onAuthStateChanged = () => () => {};
export const signInWithPopup = async () => {
  throw disabledError('signInWithPopup');
};
export const signOut = async () => {};

// firebase/firestore
export const getFirestore = () => null;
export const collection = () => {
  throw disabledError('collection');
};
export const deleteDoc = async () => {
  throw disabledError('deleteDoc');
};
export const doc = () => {
  throw disabledError('doc');
};
export const getDoc = async () => {
  throw disabledError('getDoc');
};
export const getDocs = async () => {
  throw disabledError('getDocs');
};
export const limit = () => {
  throw disabledError('limit');
};
export const onSnapshot = () => () => {};
export const orderBy = () => {
  throw disabledError('orderBy');
};
export const query = () => {
  throw disabledError('query');
};
export const setDoc = async () => {
  throw disabledError('setDoc');
};
export const updateDoc = async () => {
  throw disabledError('updateDoc');
};
export const where = () => {
  throw disabledError('where');
};
export const writeBatch = () => {
  throw disabledError('writeBatch');
};

// firebase/functions
export const getFunctions = () => null;
export const httpsCallable = () => {
  throw disabledError('httpsCallable');
};
