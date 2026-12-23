import { create } from 'zustand';
import apiClient from '../services/client';
import {
  getAccountAccessRoute,
  inferBlockedStatusFromError,
  isApprovedAccountStatus,
  normalizeAccountStatus,
} from '../utils/accountStatus';
import { getDefaultRouteForRole } from '../utils/authRoles';
import { formatAuthErrorMessage } from '../utils/authErrorMessages';
import { devLogger } from '../utils/devLogger';

const AUTH_STORAGE_KEY = 'auth-storage';
const PROFILE_CACHE_TTL = 20 * 1000; // short TTL to keep UI responsive while staying reasonably fresh
let profileRefreshRequest = null;

const loadAdminUsersSilently = async () => {
  try {
    const useAdminStore = (await import('./useAdminStore')).default;
    await useAdminStore.getState().loadUsers({ force: true });
  } catch {
    // Keep auth flows independent from admin list hydration.
  }
};

const readStoredAuthState = () => {
  if (typeof window === 'undefined' || !window.localStorage) return {};

  try {
    const raw = window.localStorage.getItem(AUTH_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed?.state || {};
  } catch {
    return {};
  }
};

const writeStoredAuthState = (nextState = {}) => {
  if (typeof window === 'undefined' || !window.localStorage) return;

  try {
    const raw = window.localStorage.getItem(AUTH_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    const currentState = parsed?.state || {};
    window.localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify({ state: { ...currentState, ...nextState } }));
  } catch {
    // Best-effort only.
  }
};

const clearStoredAuthState = () => {
  if (typeof window === 'undefined' || !window.localStorage) return;

  try {
    window.localStorage.removeItem(AUTH_STORAGE_KEY);
  } catch {
    // Ignore storage failures.
  }
};

const buildAuthOutcome = (user) => {
  const status = normalizeAccountStatus(user?.status);
  const profileCompletionRequired = Boolean(user?.profileCompletionRequired);
  return {
    ok: true,
    status,
    user: user || null,
    redirectTo: profileCompletionRequired
      ? '/auth?profile=complete'
      : getAccountAccessRoute(status) || getDefaultRouteForRole(user?.role),
    canAccessApp: isApprovedAccountStatus(status) && !profileCompletionRequired,
  };
};

const buildBlockedOutcome = (status, user = null, error = null) => ({
  ok: false,
  status: normalizeAccountStatus(status),
  user,
  error,
  redirectTo: getAccountAccessRoute(status),
  canAccessApp: false,
});

const buildVerificationRequiredOutcome = (user = null) => ({
  ok: true,
  status: normalizeAccountStatus('verification_required'),
  user,
  error: null,
  redirectTo: getAccountAccessRoute('verification_required'),
  canAccessApp: false,
});

const normalizeBillingMode = (value) => (
  String(value || '').trim().toLowerCase() === 'quantity_only' ? 'quantity_only' : 'standard'
);

const parseWalletBalanceCandidate = (value) => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;

  const normalized = value.replace(/,/g, '').trim();
  const numericMatch = normalized.match(/-?\d+(?:\.\d+)?/);
  if (!numericMatch) return null;

  const numericValue = Number(numericMatch[0]);
  return Number.isFinite(numericValue) ? numericValue : null;
};

const resolvePersistedWalletBalance = (user) => {
  const candidates = [
    user?.walletBalance,
    user?.balance,
    user?.coins,
    user?.currentBalance,
    user?.availableBalance,
    user?.wallet?.walletBalance,
    user?.wallet?.balance,
    user?.wallet?.coins,
    user?.wallet?.currentBalance,
    user?.wallet?.availableBalance,
  ];
  const numbers = candidates
    .map(parseWalletBalanceCandidate)
    .filter((value) => value !== null);

  return numbers.find((value) => value < 0) ?? numbers[0] ?? 0;
};

const pickPersistedUser = (user) => {
  if (!user) return null;
  const walletBalance = resolvePersistedWalletBalance(user);

  const rawGroup = (
    user.group && typeof user.group === 'object'
      ? user.group
      : user.groupId && typeof user.groupId === 'object'
        ? user.groupId
        : (user.group || user.groupId || null)
  );

  return {
    id: user.id || user._id || user.userId || '',
    _id: user._id || user.id || user.userId || '',
    name: user.name || '',
    username: user.username || '',
    email: user.email || '',
    avatar: user.avatar || '',
    role: user.role || 'customer',
    permissions: Array.isArray(user.permissions) ? user.permissions : [],
    status: normalizeAccountStatus(user.status),
    verified: user.verified !== undefined ? Boolean(user.verified) : undefined,
    signupMethod: user.signupMethod || '',
    authProvider: user.authProvider || '',
    coins: walletBalance,
    walletBalance,
    balance: walletBalance,
    currency: user.currency || 'USD',
    country: user.country || '',
    countryName: user.countryName || '',
    profileCompletionRequired: Boolean(user.profileCompletionRequired),
    missingProfileFields: Array.isArray(user.missingProfileFields) ? user.missingProfileFields : [],
    profileCompletionReferral: user.profileCompletionReferral || null,
    group: user.group || '',
    groupName: user.groupName || user.group || '',
    groupId: user.groupId || '',
    groupPercentage: user.groupPercentage ?? null,
    creditLimit: user.creditLimit ?? 0,
    quantityLimit: user.quantityLimit ?? 0,
    quantityUsed: user.quantityUsed ?? 0,
    billingMode: normalizeBillingMode(user.billingMode || (typeof rawGroup === 'object' ? rawGroup?.billingMode : '')),
    phone: user.phone || '',
    twoFactorEnabled: user.twoFactorEnabled !== undefined ? Boolean(user.twoFactorEnabled) : undefined,
    emailChangedPending: user.emailChangedPending !== undefined ? Boolean(user.emailChangedPending) : undefined,
    createdAt: user.createdAt || '',
    updatedAt: user.updatedAt || '',
  };
};

  const persistedAuthState = readStoredAuthState();
  const persistedAuthUser = pickPersistedUser(persistedAuthState.user);

const useAuthStore = create((set, get) => ({
    user: persistedAuthUser,
    token: persistedAuthState.token || null,
    isAuthenticated: Boolean(persistedAuthState.token),
      isLoading: false,
      error: null,
    blockedStatus: persistedAuthState.blockedStatus || null,
    blockedUser: persistedAuthState.blockedUser || null,
    profileLastLoadedAt: persistedAuthState.profileLastLoadedAt || 0,

      setBlockedAccess: (status, user = null) => {
        const normalizedStatus = normalizeAccountStatus(status);
        set({
          blockedStatus: normalizedStatus,
          blockedUser: user || null,
        });
        return buildBlockedOutcome(normalizedStatus, user);
      },

      clearBlockedAccess: () => {
        set({ blockedStatus: null, blockedUser: null });
      },

      login: async (email, password) => {
        set({
          isLoading: true,
          error: null,
          blockedStatus: null,
          blockedUser: null,
        });
        try {
          const response = await apiClient.auth.login(email, password);
          if (response?.requires2FA) {
            writeStoredAuthState({token:null,user:null,isAuthenticated:false});
            set({
              user: null,
              token: null,
              isAuthenticated: false,
              isLoading: false,
              blockedStatus: null,
              blockedUser: null,
              profileLastLoadedAt: 0,
            });
            return {
              ok: true,
              requires2FA: true,
              tempToken: response.tempToken || response.twoFactorToken,
              twoFactorToken: response.tempToken || response.twoFactorToken,
              user: response.user || null,
              canAccessApp: false,
            };
          }
          const outcome = buildAuthOutcome(response.user);

          set({
            user: response.user,
            token: response.token || null,
            isAuthenticated: true,
            isLoading: false,
            blockedStatus: outcome.canAccessApp ? null : outcome.status,
            blockedUser: outcome.canAccessApp ? null : response.user,
            profileLastLoadedAt: Date.now(),
          });
          writeStoredAuthState({
            user: response.user,
            token: response.token || null,
            isAuthenticated: true,
            blockedStatus: outcome.canAccessApp ? null : outcome.status,
            blockedUser: outcome.canAccessApp ? null : response.user,
            profileLastLoadedAt: Date.now(),
          });

          return outcome;
        } catch (err) {
          const blockedStatus = inferBlockedStatusFromError(err);
          const formattedError = formatAuthErrorMessage(err, { action: 'login' });
          if (blockedStatus) {
            const blockedUser = email ? { email } : null;
            set({
              user: null,
              token: null,
              error: formattedError,
              isLoading: false,
              blockedStatus,
              blockedUser,
              isAuthenticated: false,
              profileLastLoadedAt: 0,
            });
            return buildBlockedOutcome(blockedStatus, blockedUser, formattedError);
          }

          set({
            user: null,
            token: null,
            error: formattedError,
            isLoading: false,
            isAuthenticated: false,
            blockedStatus: null,
            blockedUser: null,
            profileLastLoadedAt: 0,
          });
          return { ok: false, error: formattedError };
        }
      },

      verifyTwoFactor: async ({ tempToken, twoFactorToken, code }) => {
        set({ isLoading: true, error: null });
        try {
          const response = await apiClient.auth.verifyTwoFactor({
            tempToken: tempToken || twoFactorToken,
            twoFactorToken: tempToken || twoFactorToken,
            code,
          });
          const outcome = buildAuthOutcome(response.user);
          set({
            user: response.user,
            token: response.token || null,
            isAuthenticated: true,
            isLoading: false,
            blockedStatus: outcome.canAccessApp ? null : outcome.status,
            blockedUser: outcome.canAccessApp ? null : response.user,
            profileLastLoadedAt: Date.now(),
          });
          writeStoredAuthState({
            user: response.user,
            token: response.token || null,
            isAuthenticated: true,
            blockedStatus: outcome.canAccessApp ? null : outcome.status,
            blockedUser: outcome.canAccessApp ? null : response.user,
            profileLastLoadedAt: Date.now(),
          });
          return outcome;
        } catch (err) {
          const formattedError = formatAuthErrorMessage(err, { action: 'login' });
          set({ error: formattedError, isLoading: false, isAuthenticated: false });
          return { ok: false, error: formattedError };
        }
      },

      loginWithGoogle: async (options = {}) => {
        set({
          isLoading: true,
          error: null,
          blockedStatus: null,
          blockedUser: null,
        });
        try {
          const response = await apiClient.auth.loginWithGoogle(options);
          if (response?.requires2FA) {
            writeStoredAuthState({token:null,user:null,isAuthenticated:false});
            set({isLoading:false,isAuthenticated:false,token:null,user:null});
            return {...response,ok:false};
          }
          if (response?.redirectTo && !response?.user && !response?.token) {
            const callbackStatus = normalizeAccountStatus(response?.status);

            set({
              user: null,
              token: null,
              isAuthenticated: false,
              isLoading: false,
              blockedStatus: callbackStatus || null,
              blockedUser: null,
              profileLastLoadedAt: 0,
            });

            return {
              ok: false,
              status: callbackStatus,
              user: null,
              error: null,
              redirectTo: response.redirectTo,
              canAccessApp: false,
            };
          }

          if (!response?.token || !response?.user) {
            writeStoredAuthState({ token: null, user: null, isAuthenticated: false });
            throw new Error('Google sign-in did not return an active session.');
          }

          const outcome = buildAuthOutcome(response.user);

          set({
            user: response.user,
            token: response.token || null,
            isAuthenticated: true,
            isLoading: false,
            blockedStatus: outcome.canAccessApp ? null : outcome.status,
            blockedUser: outcome.canAccessApp ? null : response.user,
            profileLastLoadedAt: Date.now(),
          });
          writeStoredAuthState({
            user: response.user,
            token: response.token || null,
            isAuthenticated: true,
            blockedStatus: outcome.canAccessApp ? null : outcome.status,
            blockedUser: outcome.canAccessApp ? null : response.user,
            profileLastLoadedAt: Date.now(),
          });
          await loadAdminUsersSilently();
          return outcome;
        } catch (err) {
          const blockedStatus = inferBlockedStatusFromError(err);
          const formattedError = formatAuthErrorMessage(err, { action: 'google' });
          if (blockedStatus) {
            set({
              user: null,
              token: null,
              error: formattedError,
              isLoading: false,
              blockedStatus,
              blockedUser: null,
              isAuthenticated: false,
              profileLastLoadedAt: 0,
            });
            return buildBlockedOutcome(blockedStatus, null, formattedError);
          }

          set({
            user: null,
            token: null,
            error: formattedError,
            isLoading: false,
            isAuthenticated: false,
            blockedStatus: null,
            blockedUser: null,
            profileLastLoadedAt: 0,
          });
          return { ok: false, error: formattedError };
        }
      },

      signup: async (userData) => {
        set({
          isLoading: true,
          error: null,
          blockedStatus: null,
          blockedUser: null,
        });
        try {
          const response = await apiClient.auth.register(userData);
          if (response?.token && response?.user) {
            const outcome = buildAuthOutcome(response.user);

            set({
              user: response.user,
              token: response.token,
              isAuthenticated: true,
              isLoading: false,
              blockedUser: outcome.canAccessApp ? null : response.user,
              profileLastLoadedAt: Date.now(),
            });
            writeStoredAuthState({
              user: response.user,
              token: response.token,
              isAuthenticated: true,
              blockedStatus: outcome.canAccessApp ? null : outcome.status,
              blockedUser: outcome.canAccessApp ? null : response.user,
              profileLastLoadedAt: Date.now(),
            });

            await loadAdminUsersSilently();
            return outcome;
          }

          const status = normalizeAccountStatus(response?.user?.status);
          const effectiveStatus = status === 'pending' ? 'approved' : status;
          const requiresEmailVerification = response?.user?.verified === false
            && String(response?.user?.signupMethod || userData?.signupMethod || 'email').toLowerCase() !== 'google';

          await loadAdminUsersSilently();

          set({
            user: null,
            token: null,
            isAuthenticated: false,
            isLoading: false,
            blockedStatus: requiresEmailVerification ? 'verification_required' : null,
            blockedUser: requiresEmailVerification
              ? (response?.user || {
                  email: userData?.email,
                  name: userData?.name || userData?.username,
                })
              : null,
          });
          clearStoredAuthState();

          if (requiresEmailVerification) {
            return buildVerificationRequiredOutcome(response?.user || {
              email: userData?.email,
              name: userData?.name || userData?.username,
            });
          }

          return {
            ok: true,
            status: effectiveStatus,
            user: response?.user || null,
            redirectTo: getAccountAccessRoute(effectiveStatus) || getDefaultRouteForRole(response?.user?.role),
            canAccessApp: false,
          };
        } catch (err) {
          const formattedError = formatAuthErrorMessage(err, { action: 'register' });
          set({
            error: formattedError,
            isLoading: false,
            blockedStatus: null,
            blockedUser: null,
          });
          return { ok: false, error: formattedError };
        }
      },

      logout: async () => {
        profileRefreshRequest = null;
        const currentUserId = get()?.user?.id || get()?.user?._id || null;

        // OSC-003: Send backend logout request BEFORE clearing local auth token
        // so the Authorization Bearer header / refresh token is revoked server-side.
        try {
          await apiClient.auth.logout?.();
        } catch {
          // Local cleanup in finally still guarantees client session termination.
        } finally {
          set({
            user: null,
            token: null,
            isAuthenticated: false,
            isLoading: false,
            error: null,
            blockedStatus: null,
            blockedUser: null,
            profileLastLoadedAt: 0,
          });
          clearStoredAuthState();

          // OSC-016: Clear AI assistant chat history from localStorage on logout.
          try {
            if (typeof window !== 'undefined' && window.localStorage) {
              window.localStorage.removeItem('oscar-ai-assistant-history-v1');
              if (currentUserId) {
                window.localStorage.removeItem(`oscar-ai-assistant-history-v1:${currentUserId}`);
              }
            }
          } catch {
            // Ignore storage access errors.
          }
        }
      },

      updateUserSession: (updates) => {
        const { user, token } = get();
        if (user) {
          const nextUser = { ...user, ...updates };
          const nextStatus = normalizeAccountStatus(nextUser?.status);
          set({
            user: nextUser,
            blockedStatus: isApprovedAccountStatus(nextStatus) ? null : nextStatus,
            blockedUser: isApprovedAccountStatus(nextStatus) ? null : nextUser,
            profileLastLoadedAt: Date.now(),
          });
          writeStoredAuthState({
            user: nextUser,
            token: token || null,
            isAuthenticated: true,
            blockedStatus: isApprovedAccountStatus(nextStatus) ? null : nextStatus,
            blockedUser: isApprovedAccountStatus(nextStatus) ? null : nextUser,
            profileLastLoadedAt: Date.now(),
          });
        }
      },

      completeGoogleProfileSetup: async ({ country, countryName, currency, referrerCode } = {}) => {
        const { user, token } = get();
        if (!user?.id) {
          throw new Error('No authenticated user found');
        }

        const normalizedCountry = String(country || '').trim().toUpperCase();
        const normalizedCurrency = String(currency || '').trim().toUpperCase();
        const updatedUser = await apiClient.auth.completeProfile({
          country: normalizedCountry,
          currency: normalizedCurrency,
          referrerCode,
        });
        const nextUser = {
          ...user,
          ...updatedUser,
          country: updatedUser?.country || normalizedCountry,
          countryName: updatedUser?.countryName || countryName || '',
          currency: updatedUser?.currency || normalizedCurrency,
          profileCompletionRequired: Boolean(updatedUser?.profileCompletionRequired),
          missingProfileFields: Array.isArray(updatedUser?.missingProfileFields) ? updatedUser.missingProfileFields : [],
          profileCompletionReferral: updatedUser?.profileCompletionReferral || null,
        };
        const nextStatus = normalizeAccountStatus(nextUser?.status);

        set({
          user: nextUser,
          blockedStatus: isApprovedAccountStatus(nextStatus) ? null : nextStatus,
          blockedUser: isApprovedAccountStatus(nextStatus) ? null : nextUser,
          profileLastLoadedAt: Date.now(),
        });
        writeStoredAuthState({
          user: nextUser,
          token: token || null,
          isAuthenticated: Boolean(token),
          blockedStatus: isApprovedAccountStatus(nextStatus) ? null : nextStatus,
          blockedUser: isApprovedAccountStatus(nextStatus) ? null : nextUser,
          profileLastLoadedAt: Date.now(),
        });

        return nextUser;
      },

      refreshProfile: async ({ force = true } = {}) => {
        try {
          const currentState = get();
          const currentUserId = currentState.user?.id;
          if (!currentUserId) return null;

          const loadedAt = Number(currentState.profileLastLoadedAt || 0);
          const cacheAge = loadedAt ? (Date.now() - loadedAt) : Number.POSITIVE_INFINITY;
          const cacheIsFresh = cacheAge >= 0 && cacheAge < PROFILE_CACHE_TTL;

          // Serve cached profile when still fresh to prevent refetch storms.
          if (currentState.user && cacheIsFresh) {
            return currentState.user;
          }

          const hasFreshProfile = (
            !force
            && currentState.user
          );

          if (hasFreshProfile) {
            return currentState.user;
          }

          if (profileRefreshRequest) {
            return profileRefreshRequest;
          }

          profileRefreshRequest = apiClient.auth.getProfile(currentUserId)
            .then((profile) => {
              const current = get();
              const nextUser = { ...current.user, ...profile };
              const nextStatus = normalizeAccountStatus(profile?.status);

              set({
                user: nextUser,
                blockedStatus: isApprovedAccountStatus(nextStatus) ? null : nextStatus,
                blockedUser: isApprovedAccountStatus(nextStatus) ? null : nextUser,
                profileLastLoadedAt: Date.now(),
              });
              writeStoredAuthState({
                user: nextUser,
                token: current.token || null,
                isAuthenticated: Boolean(current.token),
                blockedStatus: isApprovedAccountStatus(nextStatus) ? null : nextStatus,
                blockedUser: isApprovedAccountStatus(nextStatus) ? null : nextUser,
                profileLastLoadedAt: Date.now(),
              });
              return profile;
            })
            .catch((err) => {
              devLogger.warnUnlessBenign('[AuthStore] refreshProfile failed:', err, { once: true });
              return null;
            })
            .finally(() => {
              profileRefreshRequest = null;
            });

          return profileRefreshRequest;
        } catch (err) {
          devLogger.warnUnlessBenign('[AuthStore] refreshProfile failed:', err, { once: true });
          return null;
        }
      },
}));

export default useAuthStore;
