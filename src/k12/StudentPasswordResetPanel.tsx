import React, { useState } from 'react';
import { Check, Copy, Eye, EyeOff, KeyRound, X } from 'lucide-react';
import { cnApi } from '../lib/cnApi';

interface Props {
  studentUid: string;
  studentName: string;
  onClose: () => void;
}

export default function StudentPasswordResetPanel({
  studentUid,
  studentName,
  onClose,
}: Props) {
  const [resetTab, setResetTab] = useState<'direct' | 'code'>('direct');
  const [directNewPwd, setDirectNewPwd] = useState('');
  const [directConfirmPwd, setDirectConfirmPwd] = useState('');
  const [showDirectPwd, setShowDirectPwd] = useState(false);
  const [resetBusy, setResetBusy] = useState(false);
  const [resetMsg, setResetMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [studentResetCode, setStudentResetCode] = useState<{
    code: string;
    expiresAt: number;
    studentPhoneMasked: string;
  } | null>(null);
  const [copiedResetCode, setCopiedResetCode] = useState(false);

  const handleGuardianDirectReset = async (e: React.FormEvent) => {
    e.preventDefault();
    if (directNewPwd.length < 6) {
      setResetMsg({ kind: 'err', text: '新密码至少需要 6 位' });
      return;
    }
    if (directNewPwd !== directConfirmPwd) {
      setResetMsg({ kind: 'err', text: '两次输入的新密码不一致' });
      return;
    }
    setResetBusy(true);
    setResetMsg(null);
    try {
      const res = await cnApi.guardianResetStudentPassword(studentUid, directNewPwd);
      setDirectNewPwd('');
      setDirectConfirmPwd('');
      setResetMsg({
        kind: 'ok',
        text: `已为 ${studentName}（${res.studentPhoneMasked}）重置登录密码，孩子现在可直接用手机号和新密码登录！`,
      });
    } catch (err) {
      setResetMsg({
        kind: 'err',
        text: err instanceof Error ? err.message : '重置密码失败，请稍后重试',
      });
    } finally {
      setResetBusy(false);
    }
  };

  const handleIssueStudentResetCode = async () => {
    setResetBusy(true);
    setResetMsg(null);
    setCopiedResetCode(false);
    try {
      const res = await cnApi.issueStudentResetCode(studentUid);
      setStudentResetCode(res);
    } catch (err) {
      setResetMsg({
        kind: 'err',
        text: err instanceof Error ? err.message : '生成重置码失败，请稍后重试',
      });
    } finally {
      setResetBusy(false);
    }
  };

  const handleCopyStudentResetCode = async (code: string, phoneMasked: string) => {
    try {
      await navigator.clipboard.writeText(
        `Vanpower K12 密码重置码：${code}（15分钟内有效，适用手机号 ${phoneMasked}，请在登录页点“忘记密码”输入）`
      );
      setCopiedResetCode(true);
      window.setTimeout(() => setCopiedResetCode(false), 2500);
    } catch {
      // Clipboard fallback ignored
    }
  };

  return (
    <div className="chunky bg-amber-50 p-5 mt-4">
      <div className="flex items-center justify-between gap-2 mb-3">
        <h2 className="text-lg font-black flex items-center gap-1.5">
          <KeyRound className="w-5 h-5 text-amber-700" aria-hidden="true" />
          协助「{studentName}」重置登录密码
        </h2>
        <button
          type="button"
          onClick={onClose}
          className="p-1 rounded-full hover:bg-amber-200"
          aria-label="收起重置面板"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="inline-flex gap-1.5 p-1 rounded-xl border-2 border-ink/20 bg-white mb-4">
        <button
          type="button"
          onClick={() => {
            setResetTab('direct');
            setResetMsg(null);
          }}
          className={`px-3 py-1.5 rounded-lg text-xs font-black transition-colors ${
            resetTab === 'direct' ? 'bg-ink text-white' : 'text-slate-600 hover:text-ink'
          }`}
        >
          直接设置新密码
        </button>
        <button
          type="button"
          onClick={() => {
            setResetTab('code');
            setResetMsg(null);
          }}
          className={`px-3 py-1.5 rounded-lg text-xs font-black transition-colors ${
            resetTab === 'code' ? 'bg-ink text-white' : 'text-slate-600 hover:text-ink'
          }`}
        >
          生成 6 位重置码
        </button>
      </div>

      {resetTab === 'direct' ? (
        <form onSubmit={handleGuardianDirectReset} className="space-y-3">
          <p className="text-xs font-bold text-slate-600">
            孩子忘记手机登录密码时，您可直接为其设置一个新的登录密码，孩子即可立即用手机号 + 新密码登录。
          </p>
          <div className="grid sm:grid-cols-2 gap-2.5">
            <div className="relative">
              <input
                type={showDirectPwd ? 'text' : 'password'}
                autoComplete="new-password"
                maxLength={64}
                value={directNewPwd}
                onChange={(e) => setDirectNewPwd(e.target.value)}
                placeholder="输入新密码（6~64位）"
                className="w-full px-3.5 py-2.5 pr-10 rounded-xl border-2 border-ink bg-white font-bold text-sm outline-none focus:ring-2 focus:ring-amber-400"
              />
              <button
                type="button"
                onClick={() => setShowDirectPwd((v) => !v)}
                aria-label={showDirectPwd ? '隐藏密码' : '显示密码'}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-500 hover:text-ink"
              >
                {showDirectPwd ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
            <input
              type={showDirectPwd ? 'text' : 'password'}
              autoComplete="new-password"
              maxLength={64}
              value={directConfirmPwd}
              onChange={(e) => setDirectConfirmPwd(e.target.value)}
              placeholder="再次确认新密码"
              className="w-full px-3.5 py-2.5 rounded-xl border-2 border-ink bg-white font-bold text-sm outline-none focus:ring-2 focus:ring-amber-400"
            />
          </div>
          <button
            type="submit"
            disabled={resetBusy}
            className="px-5 py-2.5 rounded-xl border-[3px] border-ink bg-yellow-300 hover:bg-yellow-400 text-sm font-black disabled:opacity-50"
          >
            {resetBusy ? '重置中…' : '确认重置孩子密码'}
          </button>
        </form>
      ) : (
        <div className="space-y-3">
          <p className="text-xs font-bold text-slate-600">
            生成一个 15 分钟内有效的一次性 6 位数字重置码，发给孩子在登录框「忘记密码？」中自行设置新密码。
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              disabled={resetBusy}
              onClick={() => void handleIssueStudentResetCode()}
              className="px-5 py-2.5 rounded-xl border-[3px] border-ink bg-yellow-300 hover:bg-yellow-400 text-sm font-black disabled:opacity-50"
            >
              {resetBusy ? '生成中…' : studentResetCode ? '重新生成重置码' : '生成 6 位重置码'}
            </button>
            {studentResetCode && (
              <>
                <span className="px-4 py-2 rounded-xl border-[3px] border-ink bg-white font-black text-xl tracking-[0.2em]">
                  {studentResetCode.code}
                </span>
                <button
                  type="button"
                  onClick={() =>
                    void handleCopyStudentResetCode(
                      studentResetCode.code,
                      studentResetCode.studentPhoneMasked
                    )
                  }
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl border-[3px] border-ink bg-emerald-300 hover:bg-emerald-400 text-xs font-black"
                >
                  {copiedResetCode ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
                  {copiedResetCode ? '已复制重置码' : '复制发给孩子'}
                </button>
                <span className="text-xs font-bold text-slate-600">
                  适用手机号：{studentResetCode.studentPhoneMasked}（15 分钟有效）
                </span>
              </>
            )}
          </div>
        </div>
      )}

      {resetMsg && (
        <p
          className={`mt-3 text-xs sm:text-sm font-extrabold ${
            resetMsg.kind === 'ok' ? 'text-emerald-700' : 'text-rose-600'
          }`}
        >
          {resetMsg.text}
        </p>
      )}
    </div>
  );
}
