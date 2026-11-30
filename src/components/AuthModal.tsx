import React, { useState } from 'react';
// Stage 5: staff sign in to Supabase with email + password (STAGE5_STAFF_SIGNIN.md).
import { signInStaffWithPassword } from '../lib/otpAuth';
import { X, Mail, Lock, User as UserIcon, Eye, EyeOff, CheckCircle2, AlertCircle, Loader2, ArrowLeft, Key } from 'lucide-react';
import { getHumanAuthErrorMessage, notifySignInSuccess } from '../lib/authNotifications';
import { motion, AnimatePresence } from 'motion/react';
import { PhoneOtpForm } from './PhoneOtpForm';

interface AuthModalProps {
  isOpen: boolean;
  onClose: () => void;
  defaultMode?: 'login' | 'signup' | 'forgot';
}

export function AuthModal({ isOpen, onClose, defaultMode = 'login' }: AuthModalProps) {
  // Staff accounts are never created here, so the form is always sign-in.
  const [isLogin, setIsLogin] = useState(true);
  const [isForgotMode, setIsForgotMode] = useState(defaultMode === 'forgot');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [isSuccess, setIsSuccess] = useState(false);
  const [forgotSuccess, setForgotSuccess] = useState(false);
  // Customers sign in by phone + WhatsApp OTP; the email/password form below is
  // only for staff and the HoReCa account. It signs IN only: their logins are
  // created by an admin (scripts/staffSetPasswordLinks.ts), never here. Default
  // false, so a customer never sees a password field.
  const [staffMode, setStaffMode] = useState(false);

  // Sync mode if defaultMode changes
  React.useEffect(() => {
    setIsForgotMode(defaultMode === 'forgot');
    setIsLogin(true);
  }, [defaultMode]);

  // Reset state on open/close
  React.useEffect(() => {
    if (isOpen) {
      setError(null);
      setIsSuccess(false);
      setForgotSuccess(false);
      setLoading(false);
      setShowPassword(false);
      if (defaultMode === 'forgot') {
        setIsForgotMode(true);
      }
    }
  }, [isOpen, defaultMode]);

  if (!isOpen) return null;

  const handleModeToggle = (loginMode: boolean) => {
    setIsLogin(loginMode);
    setIsForgotMode(false);
    setForgotSuccess(false);
    setError(null);
    setShowPassword(false);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);

    const cleanEmail = email.trim();

    try {
      if (isForgotMode) {
        // No reset email: staff passwords are set from one-time links an admin
        // generates. Say so, rather than pretend an email is on its way.
        setForgotSuccess(true);
        return;
      }

      const signedIn = await signInStaffWithPassword(cleanEmail, password);
      setIsSuccess(true);
      notifySignInSuccess(signedIn.displayName || cleanEmail.split('@')[0], cleanEmail);
      setTimeout(() => {
        onClose();
      }, 800);
    } catch (err: any) {
      setError(err instanceof Error && err.message ? err.message : getHumanAuthErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 sm:p-6 overflow-y-auto">
      {/* Backdrop */}
      <div 
        onClick={onClose}
        className="fixed inset-0 bg-black/60 backdrop-blur-xs transition-opacity"
      />

      {/* Modal Container */}
      <motion.div
        initial={{ opacity: 0, scale: 0.96, y: 8 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.96, y: 8 }}
        transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
        className="relative bg-white border border-border w-full max-w-[420px] rounded-2xl shadow-[0_20px_60px_rgba(0,0,0,0.18)] p-6 sm:p-7 z-10 my-auto text-left"
      >
        {/* Close Button */}
        <button
          onClick={onClose}
          className="absolute top-4 right-4 w-8 h-8 rounded-full flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-secondary transition-colors cursor-pointer"
          aria-label="Close"
        >
          <X className="w-4 h-4" />
        </button>

        {/* Success Screen Overlay */}
        <AnimatePresence>
          {isSuccess && (
            <motion.div
              initial={{ opacity: 0, scale: 0.95 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0 }}
              className="absolute inset-0 bg-white rounded-2xl z-20 flex flex-col items-center justify-center p-6 text-center"
            >
              <div className="w-14 h-14 rounded-full bg-emerald-50 text-emerald-600 border border-emerald-200 flex items-center justify-center mb-3.5 shadow-xs">
                <CheckCircle2 className="w-8 h-8" />
              </div>
              <h3 className="text-xl font-bold text-foreground">
                {isLogin ? 'Signed In Successfully' : 'Welcome to FreshNLocal!'}
              </h3>
              <p className="text-xs text-muted-foreground mt-1 max-w-xs leading-relaxed">
                {isLogin ? 'Redirecting you to your account...' : 'Your account has been created. Happy shopping!'}
              </p>
            </motion.div>
          )}
        </AnimatePresence>

        {!staffMode ? (
          <PhoneOtpForm
            onSuccess={() => {
              setIsSuccess(true);
              setTimeout(() => onClose(), 800);
            }}
            onStaffMode={() => {
              setStaffMode(true);
              setError(null);
            }}
          />
        ) : (
        <>
        {/* Modal Header */}
        <div className="mb-5 pr-6">
          {isForgotMode ? (
            <div className="flex items-center gap-2 mb-1">
              <button
                type="button"
                onClick={() => {
                  setIsForgotMode(false);
                  setIsLogin(true);
                  setError(null);
                }}
                className="p-1 -ml-1 text-muted-foreground hover:text-foreground hover:bg-secondary rounded-lg transition-colors cursor-pointer"
                title="Back to Sign In"
              >
                <ArrowLeft className="w-4 h-4" />
              </button>
              <h2 className="text-2xl font-bold text-foreground tracking-tight">
                Reset Password
              </h2>
            </div>
          ) : (
            <h2 className="text-2xl font-bold text-foreground tracking-tight">
              {isLogin ? 'Welcome Back' : 'Create Account'}
            </h2>
          )}
          <p className="text-xs text-muted-foreground mt-1 leading-relaxed">
            {isForgotMode
              ? "Staff passwords are set from a one-time link that an admin gives you. No email is sent."
              : isLogin
              ? 'Sign in to access your orders, saved items, and local deliveries.'
              : 'Join FreshNLocal to get fresh farm produce delivered to your doorstep.'}
          </p>
        </div>

        {/* Error Alert Box */}
        {error && (
          <motion.div
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0 }}
            className="mb-4 p-3 rounded-xl bg-red-50 border border-red-200/80 text-red-700 flex items-start gap-2.5 text-xs leading-snug"
          >
            <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
            <span className="font-medium">{error}</span>
          </motion.div>
        )}

        {isForgotMode && forgotSuccess ? (
          <div className="space-y-4">
            <div className="p-4 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs space-y-2">
              <div className="flex items-center gap-2 font-bold text-sm text-emerald-700">
                <CheckCircle2 className="w-5 h-5 text-emerald-600" />
                <span>Ask an admin for a new link</span>
              </div>
              <p className="text-[11px] leading-relaxed">
                Staff passwords are set from a one-time link, not by email. Ask an admin to send you a new set-password link, open it, choose a password, then sign in here.
              </p>
            </div>

            <button
              type="button"
              onClick={() => {
                setIsForgotMode(false);
                setIsLogin(true);
                setForgotSuccess(false);
                setError(null);
              }}
              className="w-full h-11 bg-primary hover:bg-[#009e45] text-white text-xs font-bold uppercase tracking-wider rounded-xl transition-all shadow-sm flex items-center justify-center gap-2 cursor-pointer"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>Back to Sign In</span>
            </button>
          </div>
        ) : (
          <>
            {/* Form Fields */}
            <form onSubmit={handleSubmit} className="space-y-3.5">
              {!isForgotMode && !isLogin && (
                <div>
                  <label className="block text-xs font-semibold text-foreground/85 mb-1.5">
                    Full Name
                  </label>
                  <div className="relative">
                    <input
                      required
                      type="text"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder="Your Name"
                      className="w-full h-11 px-3.5 pl-10 bg-secondary/40 border border-border rounded-xl text-sm text-foreground placeholder:text-muted-foreground/60 outline-none focus:border-primary focus:bg-white transition-colors"
                      autoComplete="name"
                    />
                    <UserIcon className="w-4 h-4 text-muted-foreground absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  </div>
                </div>
              )}

              <div>
                <label className="block text-xs font-semibold text-foreground/85 mb-1.5">
                  Email Address
                </label>
                <div className="relative">
                  <input
                    required
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="name@example.com"
                    className="w-full h-11 px-3.5 pl-10 bg-secondary/40 border border-border rounded-xl text-sm text-foreground placeholder:text-muted-foreground/60 outline-none focus:border-primary focus:bg-white transition-colors"
                    autoComplete="email"
                  />
                  <Mail className="w-4 h-4 text-muted-foreground absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                </div>
              </div>

              {!isForgotMode && (
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="text-xs font-semibold text-foreground/85">
                      Password
                    </label>
                    {isLogin && (
                      <button
                        type="button"
                        onClick={() => {
                          setIsForgotMode(true);
                          setError(null);
                        }}
                        className="text-[11px] font-bold text-primary hover:underline cursor-pointer"
                      >
                        Forgot Password?
                      </button>
                    )}
                  </div>
                  <div className="relative">
                    <input
                      required
                      type={showPassword ? 'text' : 'password'}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="••••••••"
                      className="w-full h-11 px-3.5 pl-10 pr-11 bg-secondary/40 border border-border rounded-xl text-sm text-foreground placeholder:text-muted-foreground/60 outline-none focus:border-primary focus:bg-white transition-colors"
                      autoComplete={isLogin ? 'current-password' : 'new-password'}
                    />
                    <Lock className="w-4 h-4 text-muted-foreground absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <button
                      type="button"
                      onClick={() => setShowPassword(!showPassword)}
                      className="w-8 h-8 flex items-center justify-center text-muted-foreground hover:text-foreground absolute right-1.5 top-1/2 -translate-y-1/2 rounded-lg transition-colors cursor-pointer"
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                    >
                      {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                  {!isLogin && (
                    <p className="text-[11px] text-muted-foreground mt-1 ml-0.5">
                      Must be at least 6 characters
                    </p>
                  )}
                </div>
              )}

              {/* Primary Submit Button */}
              <button
                type="submit"
                disabled={loading}
                className="w-full h-11 mt-1 bg-primary hover:bg-[#009e45] active:scale-[0.99] text-white text-xs font-bold uppercase tracking-wider rounded-xl transition-all shadow-sm flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {loading ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>
                      {isForgotMode
                        ? 'Please wait...'
                        : isLogin
                        ? 'Signing In...'
                        : 'Creating Account...'}
                    </span>
                  </>
                ) : (
                  <span>
                    {isForgotMode
                      ? 'How do I get a new password?'
                      : isLogin
                      ? 'Sign In to Account'
                      : 'Create Account'}
                  </span>
                )}
              </button>

              {isForgotMode && (
                <button
                  type="button"
                  onClick={() => {
                    setIsForgotMode(false);
                    setIsLogin(true);
                    setError(null);
                  }}
                  className="w-full text-center text-xs font-bold text-muted-foreground hover:text-foreground pt-2 cursor-pointer"
                >
                  Remember your password? <span className="text-primary hover:underline">Back to Sign In</span>
                </button>
              )}
            </form>

          </>
        )}

        {/* Back out of the staff form. A customer who lands here by accident
            should not have to close the modal to get their phone field back. */}
        <div className="text-center text-xs text-muted-foreground mt-4.5 pt-3.5 border-t border-border/60">
          Not a staff member?
          <button
            type="button"
            onClick={() => {
              setStaffMode(false);
              setIsForgotMode(false);
              setIsLogin(true);
              setError(null);
            }}
            className="text-primary font-bold hover:underline cursor-pointer ml-1.5"
          >
            Sign in with your mobile
          </button>
        </div>
        </>
        )}
      </motion.div>
    </div>
  );
}
