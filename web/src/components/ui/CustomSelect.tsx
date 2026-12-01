import { Check, ChevronDown } from 'lucide-react';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { AnchoredPopover } from './AnchoredPopover';
import './CustomSelect.css';

export interface CustomSelectOption {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
}

export interface CustomSelectProps {
  value: string;
  options: CustomSelectOption[];
  onChange: (value: string) => void;
  ariaLabel: string;
  label?: string;
  disabled?: boolean;
  title?: string;
  variant?: 'topbar' | 'field';
  className?: string;
  icon?: ReactNode;
  anchored?: { open: boolean; onOpenChange: (open: boolean) => void };
}

export function CustomSelect({
  value,
  options,
  onChange,
  ariaLabel,
  label,
  disabled = false,
  title,
  variant = 'field',
  className = '',
  icon,
  anchored,
}: CustomSelectProps) {
  const [localOpen, setLocalOpen] = useState(false);
  const open = anchored?.open ?? localOpen;
  const setOpen = anchored?.onOpenChange ?? setLocalOpen;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuId = useId();
  const selected = options.find((option) => option.value === value) ?? options[0];
  const usesPortal = Boolean(anchored);

  useEffect(() => {
    if (!open || usesPortal) return;
    const onPointerDown = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setLocalOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setLocalOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, usesPortal]);

  const optionButtons = options.map((option, index) => {
    const isSelected = option.value === value;
    const descriptionId = `${menuId}-description-${index}`;
    return (
      <button
        key={option.value}
        type="button"
        role="option"
        aria-label={option.label}
        aria-describedby={option.description ? descriptionId : undefined}
        aria-selected={isSelected}
        className={`aura-menu-select__option ${isSelected ? 'is-selected' : ''}`}
        disabled={option.disabled}
        onClick={() => {
          onChange(option.value);
          setOpen(false);
          triggerRef.current?.focus();
        }}
      >
        <span className="aura-menu-select__option-copy">
          <strong>{option.label}</strong>
          {option.description ? <small id={descriptionId}>{option.description}</small> : null}
        </span>
        <span className="aura-menu-select__check" aria-hidden="true">
          {isSelected ? <Check size={14} /> : null}
        </span>
      </button>
    );
  });

  return (
    <div ref={rootRef} className={`aura-menu-select aura-menu-select--${variant} ${className} ${open ? 'is-open' : ''}`}>
      <button
        ref={triggerRef}
        type="button"
        className="aura-menu-select__trigger"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-controls={menuId}
        aria-expanded={open}
        disabled={disabled}
        title={anchored && title && selected ? `${title} · ${selected.label}` : title}
        onClick={() => setOpen(!open)}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        {icon ? <span className="aura-menu-select__icon" aria-hidden="true">{icon}</span> : null}
        {label ? <span className="aura-menu-select__caption">{label}</span> : null}
        <strong>{(selected?.label ?? value) || 'Choose…'}</strong>
        <ChevronDown className="aura-menu-select__chevron" size={13} aria-hidden="true" />
      </button>

      {open && anchored ? (
        <AnchoredPopover anchor={triggerRef} id={menuId} label={ariaLabel} width={300} role="listbox" align="end" className="composer-select-popover" onDismiss={() => setOpen(false)}>
          <div className="composer-select-popover__options" onKeyDown={(event) => {
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
            const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
            const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
            const direction = event.key === 'ArrowDown' ? 1 : -1;
            event.preventDefault();
            buttons[(index + direction + buttons.length) % buttons.length]?.focus();
          }}>
            {optionButtons}
          </div>
        </AnchoredPopover>
      ) : open ? (
        <div id={menuId} className="aura-menu-select__menu" role="listbox" aria-label={ariaLabel}>
          {optionButtons}
        </div>
      ) : null}
    </div>
  );
}
