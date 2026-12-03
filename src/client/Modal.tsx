/**
 * 通用弹窗：遮罩 + 居中对话框，ESC / 点遮罩关闭。9router 风格。
 */
import { useEffect, useRef } from 'react'

interface ModalProps {
  title: string
  onClose: () => void
  children: React.ReactNode
  /** 是否允许点遮罩/ESC 关闭（默认 true）。 */
  dismissable?: boolean
  /** 附加到 dshr-modal 的类名（如加宽）。 */
  className?: string
}

export function Modal({ title, onClose, children, dismissable = true, className = '' }: ModalProps): JSX.Element {
  const dialogRef = useRef<HTMLDivElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const dialog = dialogRef.current
    const focusable = (): HTMLElement[] => dialog
      ? [...dialog.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), [href], [tabindex]:not([tabindex="-1"])')]
      : []
    // 优先把焦点落到第一个输入框：弹窗头部有个关闭按钮，直接取 focusable()[0] 会停在
    // 关闭按钮上，既抢掉 autoFocus 也让键盘用户一按 Tab 就掉进关闭键。
    const firstInput = dialog?.querySelector<HTMLInputElement>('input:not(:disabled)')
    const first = (firstInput instanceof HTMLElement ? firstInput : focusable()[0]) ?? dialog
    first?.focus()

    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && dismissable) {
        onCloseRef.current()
        return
      }
      if (e.key !== 'Tab') return
      const items = focusable()
      if (items.length === 0) {
        e.preventDefault()
        dialog?.focus()
      } else if (e.shiftKey && document.activeElement === items[0]) {
        e.preventDefault()
        items[items.length - 1]?.focus()
      } else if (!e.shiftKey && document.activeElement === items[items.length - 1]) {
        e.preventDefault()
        items[0]?.focus()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      previousFocus?.focus()
    }
  }, [dismissable])

  return (
    <div
      className="dshr-modalOverlay"
      onClick={(e) => {
        if (dismissable && e.target === e.currentTarget) onClose()
      }}
    >
      <div ref={dialogRef} className={`dshr-modal${className ? ` ${className}` : ''}`} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}>
        <div className="dshr-modalHead">
          <div className="dshr-modalTitle">{title}</div>
          <button type="button" className="dshr-modalClose" onClick={onClose} aria-label="关闭">
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
              <path d="M4 4l8 8M12 4l-8 8" />
            </svg>
          </button>
        </div>
        <div className="dshr-modalBody">{children}</div>
      </div>
    </div>
  )
}
