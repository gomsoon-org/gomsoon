import {
  DndContext,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
  type Modifier,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  type CSSProperties,
  type ReactNode,
} from "react";
import { GripIcon } from "./SidebarIcons";

interface SortableHandleBinding {
  attributes: Record<string, unknown>;
  listeners: Record<string, unknown> | undefined;
  setActivatorNodeRef: (node: HTMLElement | null) => void;
  isDragging: boolean;
}

const HandleContext = createContext<SortableHandleBinding | null>(null);

const restrictToVerticalAxis: Modifier = ({ transform }) => ({
  ...transform,
  x: 0,
});

const MODIFIERS: Modifier[] = [restrictToVerticalAxis];

export function SortableDragHandle({
  ariaLabel,
  className = "sb-grip",
}: {
  ariaLabel: string;
  className?: string;
}) {
  const binding = useContext(HandleContext);
  if (!binding) return null;

  const {
    role: _role,
    "aria-roledescription": _roleDesc,
    ...restAttributes
  } = binding.attributes;

  return (
    <button
      type="button"
      ref={binding.setActivatorNodeRef}
      {...restAttributes}
      {...binding.listeners}
      aria-label={ariaLabel}
      title="Drag or press Space and arrow keys to reorder"
      className={className}
      data-dragging={binding.isDragging ? "true" : undefined}
    >
      <GripIcon size={11} />
    </button>
  );
}

function SortableItemWrapper({
  id,
  disabled,
  children,
}: {
  id: string;
  disabled: boolean;
  children: (isDragging: boolean) => ReactNode;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id, disabled });

  const style: CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    position: "relative",
    zIndex: isDragging ? 20 : undefined,
    opacity: isDragging ? 0.55 : undefined,
  };

  const handleBinding = useMemo<SortableHandleBinding>(
    () => ({
      attributes: attributes as unknown as Record<string, unknown>,
      listeners: listeners as unknown as Record<string, unknown> | undefined,
      setActivatorNodeRef,
      isDragging,
    }),
    [attributes, isDragging, listeners, setActivatorNodeRef],
  );

  return (
    <div ref={setNodeRef} style={style}>
      <HandleContext.Provider value={disabled ? null : handleBinding}>
        {children(isDragging)}
      </HandleContext.Provider>
    </div>
  );
}

export function SortableList<T>({
  items,
  getKey,
  enabled,
  onReorder,
  className,
  renderItem,
}: {
  items: readonly T[];
  getKey: (item: T) => string;
  enabled: boolean;
  onReorder: (reorderedKeys: string[]) => void;
  className?: string;
  renderItem: (item: T, index: number, isDragging: boolean) => ReactNode;
}) {
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 180, tolerance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const ids = useMemo(() => items.map(getKey), [getKey, items]);

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      if (!enabled) return;
      const { active, over } = event;
      if (!over || active.id === over.id) return;
      const oldIndex = ids.indexOf(String(active.id));
      const newIndex = ids.indexOf(String(over.id));
      if (oldIndex < 0 || newIndex < 0 || oldIndex === newIndex) return;
      onReorder(arrayMove(ids, oldIndex, newIndex));
    },
    [enabled, ids, onReorder],
  );

  if (!enabled) {
    return (
      <div className={className}>
        {items.map((item, index) => (
          <div key={getKey(item)}>{renderItem(item, index, false)}</div>
        ))}
      </div>
    );
  }

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      modifiers={MODIFIERS}
      onDragEnd={handleDragEnd}
    >
      <SortableContext items={ids} strategy={verticalListSortingStrategy}>
        <div className={className}>
          {items.map((item, index) => {
            const key = getKey(item);
            return (
              <SortableItemWrapper key={key} id={key} disabled={!enabled}>
                {(isDragging) => renderItem(item, index, isDragging)}
              </SortableItemWrapper>
            );
          })}
        </div>
      </SortableContext>
    </DndContext>
  );
}
