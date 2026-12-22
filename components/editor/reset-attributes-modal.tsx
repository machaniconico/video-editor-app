import type { ThemeColorPalette } from "@/constants/theme";
import type { AttributeCategory } from "@/lib/clip-attributes";
import { AttributeSelectionModal } from "./paste-attributes-modal";

type Props = {
  colors: ThemeColorPalette;
  availableCategories: AttributeCategory[];
  selectionCount?: number;
  targetLabel?: string;
  onCancel: () => void;
  onApply: (categories: AttributeCategory[]) => void;
};

export function ResetAttributesModal({
  colors, availableCategories, selectionCount, targetLabel, onCancel, onApply,
}: Props) {
  return <AttributeSelectionModal colors={colors} available={availableCategories} title="属性をリセット"
    subtitle={targetLabel || `選択中の${selectionCount ?? 1}件（対応する属性のみ）`}
    actionLabel="リセット" actionColor={colors.error} onCancel={onCancel}
    onApply={categories => onApply(categories)} />;
}
