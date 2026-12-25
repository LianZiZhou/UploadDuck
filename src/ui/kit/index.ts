import type * as K from './types.ts'

// STUB: replaced by the UI kit. Signatures are final.
export type * from './types.ts'
export function Icon(_: K.IconProps): React.ReactNode { return null }
export function Button(_: K.ButtonProps): React.ReactNode { return null }
export function CheckBox(_: K.CheckBoxProps): React.ReactNode { return null }
export function RadioGroup<T extends string>(_: K.RadioGroupProps<T>): React.ReactNode { return null }
export function TextBox(_: K.TextBoxProps): React.ReactNode { return null }
export function SpinBox(_: K.SpinBoxProps): React.ReactNode { return null }
export function ComboBox(_: K.ComboBoxProps): React.ReactNode { return null }
export function GroupBox(_: K.GroupBoxProps): React.ReactNode { return null }
export function Field(_: K.FieldProps): React.ReactNode { return null }
export function Tabs(_: K.TabsProps): React.ReactNode { return null }
export function ProgressBar(_: K.ProgressBarProps): React.ReactNode { return null }
export function Separator(_: K.SeparatorProps): React.ReactNode { return null }
export function Slider(_: K.SliderProps): React.ReactNode { return null }
export function Splitter(_: K.SplitterProps): React.ReactNode { return null }
export function MenuBar(_: K.MenuBarProps): React.ReactNode { return null }
export function Toolbar(_: K.ToolbarProps): React.ReactNode { return null }
export function StatusBar(_: K.StatusBarProps): React.ReactNode { return null }
export function ListView<R>(_: K.ListViewProps<R>): React.ReactNode { return null }
export function WindowFrame(_: K.WindowFrameProps): React.ReactNode { return null }
export function Dialog(_: K.DialogProps): React.ReactNode { return null }
/** Renders context menus, message boxes and imperative dialogs. Mount once per window, inside `WindowFrame`. */
export function DialogHost(): React.ReactNode { return null }
export const showContextMenu: K.ShowContextMenu = async () => {}
export const showMessageBox: K.ShowMessageBox = async () => ({ button: '', checked: false })
export const showDialog: K.ShowDialog = () => new Promise(() => {})
