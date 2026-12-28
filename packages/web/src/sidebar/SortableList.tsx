import {
  DndContext,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  closestCenter,
  useSensor,
  useSensors,
  type Announcements,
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
  useRef,
  type ComponentPropsWithoutRef,
  type CSSProperties,
  type ReactNode,
} from "react";
import { GripIcon } from "./SidebarIcons";

interface SortableHandleBinding {
  attributes: Record<string, unknown>;
  listeners: React.DOMAttributes<HTMLButtonElement> | undefined;
  setActivatorNodeRef: (node: HTMLElement | null) => void;
  isDragging: boolean;
}

const HandleContext = createContext<SortableHandleBinding | null>(null);

const restrictToVerticalAxis: Modifier = ({ transform }) => ({
  ...transform,
  x: 0,
});

const MODIFIERS: Modifier[] = [restrictToVerticalAxis];

// Keep click and keyboard activation on the chat button. Only pointer
// gestures are shared with the grip, which owns keyboard reordering.
export function SortableRowButton({
  draggableRow,
  ...props
}: ComponentPropsWithoutRef<"button"> & { draggableRow: boolean }) {
  const binding = useContext(HandleContext);
  const listeners = draggableRow ? binding?.listeners : undefined;
  return (
    <button
      {...props}
      onMouseDown={listeners?.onMouseDown}
      onTouchStart={listeners?.onTouchStart}
    />
  );
}

export function SortableDragHandle({
  ariaLabel,
  className = "sb-grip",
  onKeyboardMove,
  title = "Drag or press Space and arrow keys to reorder",
}: {
  ariaLabel: string;
  title?: string;
  onKeyboardMove?: () => void;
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
      {...(onKeyboardMove && {
        onKeyDown: (event: React.KeyboardEvent) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onKeyboardMove();
          }
        },
      })}
      aria-label={ariaLabel}
      title={title}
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
  stationary,
  children,
}: {
  id: string;
  disabled: boolean;
  stationary: boolean;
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
    transform: stationary ? undefined : CSS.Transform.toString(transform),
    transition: stationary ? "none" : transition,
    position: "relative",
    zIndex: isDragging ? 20 : undefined,
    pointerEvents: isDragging && stationary ? "none" : undefined,
    opacity: isDragging ? 0.55 : undefined,
  };

  const handleBinding = useMemo<SortableHandleBinding>(
    () => ({
      attributes: attributes as unknown as Record<string, unknown>,
      listeners,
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
  getLabel,
  destinations,
  enabled,
  onReorder,
  className,
  renderItem,
}: {
  items: readonly T[];
  destinations?: {
    open: boolean;
    start: (item: T, event: Event, list: HTMLElement) => void;
    end: (cancelled: boolean) => boolean;
  };
  getKey: (item: T) => string;
  /** Names items in screen reader announcements, which otherwise read out raw keys. */
  getLabel?: (item: T) => string;
  enabled: boolean;
  onReorder: (reorderedKeys: string[]) => void;
  className?: string;
  renderItem: (item: T, index: number, isDragging: boolean) => ReactNode;
}) {
  const list = useRef<HTMLDivElement>(null);
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 180, tolerance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const ids = useMemo(() => items.map(getKey), [getKey, items]);

  const accessibility = useMemo(() => {
    if (!getLabel) return undefined;
    const labels = new Map(items.map((item) => [getKey(item), getLabel(item)]));
    const label = (id: string | number) => labels.get(String(id)) ?? "Item";
    const position = (id: string | number) =>
      `position ${ids.indexOf(String(id)) + 1} of ${ids.length}`;
    const announcements: Announcements = {
      onDragStart: ({ active }) => `Picked up ${label(active.id)}, ${position(active.id)}.`,
      onDragOver: ({ active, over }) =>
        over ? `${label(active.id)} moved to ${position(over.id)}.` : undefined,
      onDragEnd: ({ active, over }) =>
        over
          ? `${label(active.id)} dropped at ${position(over.id)}.`
          : `${label(active.id)} was not moved.`,
      onDragCancel: ({ active }) => `Reordering cancelled. ${label(active.id)} was not moved.`,
    };
    return { announcements };
  }, [getKey, getLabel, ids, items]);

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      if (destinations?.end(false) || !enabled) return;
      const { active, over } = event;
      if (!over || active.id === over.id) return;
      const oldIndex = ids.indexOf(String(active.id));
      const newIndex = ids.indexOf(String(over.id));
      if (oldIndex < 0 || newIndex < 0 || oldIndex === newIndex) return;
      onReorder(arrayMove(ids, oldIndex, newIndex));
    },
    [destinations, enabled, ids, onReorder],
  );

  if (!enabled && !destinations) {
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
      autoScroll={!destinations?.open}
      collisionDetection={destinations && (!enabled || destinations.open) ? () => [] : closestCenter}
      onDragStart={({ active, activatorEvent }) => {
        const item = items[ids.indexOf(String(active.id))];
        if (item && list.current) destinations?.start(item, activatorEvent, list.current);
      }}
      onDragCancel={() => destinations?.end(true)}
      modifiers={MODIFIERS}
      accessibility={accessibility}
      onDragEnd={handleDragEnd}
    >
      <SortableContext items={ids} strategy={verticalListSortingStrategy}>
        <div className={className} ref={list}>
          {items.map((item, index) => {
            const key = getKey(item);
            return (
              <SortableItemWrapper key={key} id={key} disabled={false} stationary={!!destinations?.open}>
                {(isDragging) => renderItem(item, index, isDragging)}
              </SortableItemWrapper>
            );
          })}
        </div>
      </SortableContext>
    </DndContext>
  );
}
