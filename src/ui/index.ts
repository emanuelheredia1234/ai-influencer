/**
 * The design system (docs/ARCHITECTURE.md §13). Import everything from `@/ui`.
 *
 * Components are safe to render on the server unless their file starts with 'use client'
 * (fields, ActionForm, SubmitButton, ConfirmButton, CopyButton). None of them imports server
 * code, so client components may import from here too. See `src/ui/README.md` for the page
 * skeleton and the form pattern.
 */
export { ActionForm, SubmitButton, type ActionFormProps, type FormAction, type SubmitButtonProps } from './action-form';
export { BarRow, Meter, type BarRowProps, type BarTone, type MeterProps, type MeterSegment } from './bar-row';
export { Button, LinkButton, buttonClass, type ButtonProps, type ButtonSize, type ButtonVariant, type LinkButtonProps } from './button';
export { Callout, type CalloutProps, type CalloutTone } from './callout';
export { Card, DarkPanel, type CardProps, type DarkPanelProps } from './card';
export { Chip, StatusChip, STATUS_TONES, statusChip, type ChipProps, type ChipSpec, type ChipTone } from './chip';
export { ConfirmButton, type ConfirmButtonProps } from './confirm-button';
export { CopyButton, type CopyButtonProps } from './copy-button';
export { cx } from './cx';
export { DataTable, type Column, type DataTableProps } from './data-table';
export { EmptyState, type EmptyStateProps } from './empty-state';
export { EVIDENCE_LABELS, EvidenceLabel, type EvidenceLabelProps } from './evidence-label';
export {
  Checkbox,
  FileField,
  MoneyField,
  Select,
  TextArea,
  TextField,
  minorToInputValue,
  type CheckboxProps,
  type FieldBaseProps,
  type FileFieldProps,
  type MoneyFieldProps,
  type SelectOption,
  type SelectProps,
  type TextAreaProps,
  type TextFieldProps,
} from './fields';
export { useActionResult, useFormState, type FormState } from './form-context';
export { ICON_NAMES, Icon, Spinner, type IconName, type IconProps } from './icon';
export { KeyValueRows, type KeyValueRow } from './key-value-rows';
export { BLANK, Money, moneyText, type MoneyProps } from './money';
export { NumberedSteps, Stepper, type NumberedStep, type PipelineStep, type StepState } from './numbered-steps';
export { Eyebrow, PageHeader, type PageHeaderProps } from './page-header';
export { Pagination, type PaginationProps } from './pagination';
export { SampleBanner } from './sample-banner';
export { PageSkeleton, Skeleton, SkeletonText } from './skeleton';
export { StatTiles, type StatTile } from './stat-tiles';
export { Tabs, type TabItem, type TabsProps } from './tabs';
export { Timestamp, type TimestampProps } from './timestamp';
export { colors, contrastRatio, type ColorToken } from './tokens';
