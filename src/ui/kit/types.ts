import type { CSSProperties, KeyboardEvent, MouseEvent, ReactNode } from 'react'

/**
 * Component contract of the classic Win32 control set. `src/ui/kit/index.ts` exports one React component per `*Props`
 * type with the matching name (`ButtonProps` -> `Button`). All colours and metrics come from CSS variables in `kit.css`.
 */
export interface Common { className?: string; style?: CSSProperties; title?: string; disabled?: boolean; id?: string }
/** Text with `&` mnemonics is accepted by every `label`. Labels are already translated by the caller. */
export type Label = string

export interface IconProps extends Common { name: string; size?: 16 | 24 | 32 | 48 | 64; /** Small overlay in the lower right corner. */ badge?: string }
export interface ButtonProps extends Common { label?: Label; icon?: string; children?: ReactNode; onClick?: (e: MouseEvent) => void; default?: boolean; type?: 'button' | 'submit'; autoFocus?: boolean }
export interface CheckBoxProps extends Common { label: Label; checked: boolean | 'mixed'; onChange: (checked: boolean) => void }
export interface RadioGroupProps<T extends string = string> extends Common { value: T; options: { value: T; label: Label; disabled?: boolean }[]; onChange: (value: T) => void; inline?: boolean }
export interface TextBoxProps extends Common { value: string; onChange: (value: string) => void; onCommit?: (value: string) => void; onKeyDown?: (e: KeyboardEvent) => void; placeholder?: string; password?: boolean; multiline?: boolean; rows?: number; readOnly?: boolean; autoFocus?: boolean; selectOnFocus?: boolean; width?: number | string }
export interface SpinBoxProps extends Common { value: number; min?: number; max?: number; step?: number; onChange: (value: number) => void; width?: number }
export interface ComboItem { value: string; label: string; icon?: string; separator?: boolean; disabled?: boolean }
export interface ComboBoxProps extends Common { value: string; items: ComboItem[]; onChange: (value: string) => void; /** Text can be typed (CBS_DROPDOWN). */ editable?: boolean; onCommit?: (value: string) => void; placeholder?: string; width?: number | string; dropWidth?: number }
export interface GroupBoxProps extends Common { label: Label; children: ReactNode }
export interface FieldProps extends Common { label: Label; /** Label column width. */ labelWidth?: number; children: ReactNode }
export interface TabsProps extends Common { value: string; tabs: { id: string; label: Label; icon?: string; disabled?: boolean }[]; onChange: (id: string) => void; children: ReactNode }
export interface ProgressBarProps extends Common { /** 0..1, undefined = marquee. */ value?: number; width?: number | string }
export interface SeparatorProps extends Common { vertical?: boolean }
export interface SliderProps extends Common { value: number; min: number; max: number; ticks?: number; onChange: (v: number) => void }
export interface SplitterProps extends Common { /** `horizontal` = panes side by side, `vertical` = stacked. */ direction: 'horizontal' | 'vertical'; /** Size of the second pane in px. */ size: number; min?: number; onResize: (size: number) => void; first: ReactNode; second: ReactNode }

export interface MenuItem { id?: string; label?: Label; icon?: string; shortcut?: string; checked?: boolean; radio?: boolean; disabled?: boolean; separator?: boolean; default?: boolean; submenu?: MenuItem[] | (() => MenuItem[] | Promise<MenuItem[]>); onClick?: () => void }
export interface MenuBarProps extends Common { menus: { id: string; label: Label; items: MenuItem[] | (() => MenuItem[]) }[] }
/** Imperative: `showContextMenu(event, items)`; resolves when the menu closes. */
export type ShowContextMenu = (at: { clientX: number; clientY: number }, items: MenuItem[]) => Promise<void>

export interface ToolbarItem { id: string; kind?: 'button' | 'separator' | 'space' | 'custom'; label?: Label; icon?: string; disabled?: boolean; pressed?: boolean; tooltip?: string; onClick?: () => void; /** Split button menu. */ menu?: MenuItem[] | (() => MenuItem[]); render?: () => ReactNode }
export interface ToolbarProps extends Common { items: ToolbarItem[]; labels?: boolean; iconSize?: 16 | 24 | 32; onContextMenu?: (e: MouseEvent) => void }
export interface StatusBarProps extends Common { panels: { id: string; content: ReactNode; width?: number | string; onClick?: () => void }[]; grip?: boolean }

export interface Column<R> { id: string; label: string; width: number; minWidth?: number; align?: 'left' | 'right' | 'center'; sortable?: boolean; render: (row: R) => ReactNode; /** Inline editor text (F2). */ editText?: (row: R) => string }
/** Virtualised report view, used as list and as outline (tree) view. Handles 100 000 rows. */
export interface ListViewProps<R> extends Common {
  rows: R[]
  rowKey: (row: R) => string
  columns: Column<R>[]
  /** First column decoration. */
  icon?: (row: R) => { name: string; badge?: string; ghosted?: boolean } | undefined
  /** Outline mode: rows are given flattened in display order. */
  tree?: { level: (row: R) => number; expandable: (row: R) => boolean; expanded: (row: R) => boolean; onToggle: (row: R, expanded: boolean) => void }
  selection: ReadonlySet<string>
  onSelectionChange: (keys: Set<string>) => void
  sort?: { column: string; ascending: boolean }
  onSortChange?: (sort: { column: string; ascending: boolean }) => void
  onColumnsChange?: (columns: { id: string; width: number }[]) => void
  onHeaderContextMenu?: (e: MouseEvent) => void
  onActivate?: (row: R) => void
  onContextMenu?: (e: MouseEvent, row?: R) => void
  onKeyDown?: (e: KeyboardEvent) => void
  /** Controlled inline rename. */
  editing?: { key: string; column: string }
  onEditEnd?: (row: R, text: string | undefined) => void
  onDragStart?: (rows: R[], e: React.DragEvent) => void
  /** Return the effect for a drop target; `row` undefined = empty area. */
  onDragOver?: (row: R | undefined, e: React.DragEvent) => 'move' | 'copy' | 'none'
  onDrop?: (row: R | undefined, e: React.DragEvent) => void
  /** Hover time that expands folders during a drag, ms. 0 disables. */
  springLoadDelay?: number
  reorderable?: { onReorder: (keys: string[], beforeKey: string | undefined) => void }
  rowHeight?: number
  rowClassName?: (row: R) => string | undefined
  emptyText?: string
  headerHidden?: boolean
  multiple?: boolean
  autoFocus?: boolean
}

/** Window frame with caption bar, menu bar slot and resize border; draws itself on all platforms (frameless windows). */
export interface WindowFrameProps extends Common { caption: string; icon?: string; menu?: ReactNode; children: ReactNode; buttons?: { minimize?: boolean; maximize?: boolean; close?: boolean; help?: boolean }; onClose?: () => void; resizable?: boolean }
/** Modal dialog inside a window, movable by its caption. Escape = cancel, Enter = default button. */
export interface DialogProps extends Common { caption: string; icon?: string; children: ReactNode; footer?: ReactNode; onClose: () => void; onSubmit?: () => void; width?: number | string; height?: number | string }
export interface MessageBoxOptions { caption: string; message: string; detail?: string; icon?: 'info' | 'warning' | 'error' | 'question'; buttons: { id: string; label: Label; default?: boolean; cancel?: boolean }[]; checkbox?: { label: Label; checked?: boolean } }
/** Imperative; resolves with the pressed button id and checkbox state. Requires one `<DialogHost/>` per window. */
export type ShowMessageBox = (options: MessageBoxOptions) => Promise<{ button: string; checked: boolean }>
/** Imperative custom dialog: the renderer gets a `close(result)` callback. */
export type ShowDialog = <T>(render: (close: (result: T) => void) => ReactNode) => Promise<T>
