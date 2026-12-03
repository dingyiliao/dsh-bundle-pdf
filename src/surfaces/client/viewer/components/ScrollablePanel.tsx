import React, { forwardRef, useCallback, useLayoutEffect, useState } from 'react'
import { OverlayScrollbars } from './OverlayScrollbar.js'

export type PanelScrollPositions = WeakMap<object, { top: number; left: number }>

interface ScrollablePanelProps {
  className: string
  title: React.ReactNode
  titleId?: string
  headingClassName?: string
  actions?: React.ReactNode
  notice?: React.ReactNode
  children: React.ReactNode
  scrollProps?: React.HTMLAttributes<HTMLDivElement>
  scrollPositions?: PanelScrollPositions
  scrollContent?: object
  onKeyDown?: React.KeyboardEventHandler<HTMLElement>
  verticalLabel: string
  horizontalLabel: string
}

/** One fixed heading and one scroll viewport, including virtualized feature lists. */
export const ScrollablePanel = forwardRef<HTMLDivElement, ScrollablePanelProps>(function ScrollablePanel({
  className, title, titleId, headingClassName, actions, notice, children, scrollProps, onKeyDown,
  verticalLabel, horizontalLabel, scrollPositions, scrollContent,
}, forwardedRef) {
  const [target, setTarget] = useState<HTMLDivElement | null>(null)
  const attach = useCallback((element: HTMLDivElement | null) => {
    setTarget(element)
    if (typeof forwardedRef === 'function') forwardedRef(element)
    else if (forwardedRef) forwardedRef.current = element
  }, [forwardedRef])
  useLayoutEffect(() => {
    if (!target || !scrollContent || !scrollPositions) return
    let observer: ResizeObserver | undefined
    const remember = () => {
      if (target.clientHeight) scrollPositions.set(scrollContent, { top: target.scrollTop, left: target.scrollLeft })
    }
    const restore = () => {
      if (!target.clientHeight) return
      const saved = scrollPositions.get(scrollContent)
      target.scrollTop = saved?.top ?? 0
      target.scrollLeft = saved?.left ?? 0
      observer?.disconnect()
      target.addEventListener('scroll', remember, { passive: true })
    }
    if (target.clientHeight) restore()
    else {
      // A restored host tab may not have a measurable viewport until it is shown.
      observer = new ResizeObserver(restore)
      observer.observe(target)
    }
    return () => { observer?.disconnect(); target.removeEventListener('scroll', remember) }
  }, [target, scrollContent, scrollPositions])
  return <aside className={`dsh-pdf-panel ${className}`} onKeyDown={onKeyDown}>
    <div className={`dsh-pdf-panel-heading${headingClassName ? ` ${headingClassName}` : ''}`}>
      <h3 id={titleId}>{title}</h3>
      {actions}
    </div>
    {notice}
    <div tabIndex={0} {...scrollProps} className={`dsh-pdf-panel-scroll${scrollProps?.className ? ` ${scrollProps.className}` : ''}`}
      ref={attach}>{children}</div>
    <OverlayScrollbars target={target} verticalLabel={verticalLabel} horizontalLabel={horizontalLabel} />
  </aside>
})
