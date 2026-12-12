import { useEffect, useRef } from 'react'
import { useAuthStore } from '@/stores/authStore'
import { useBranchScopeStore } from '@/stores/branchScopeStore'
import api from '@/utils/api'
import { createStaffAlertSocket } from '@/utils/socket'
import { showRealtimeNotification } from '@/utils/notifications'

type StaffAlertPayload = {
  id?: string
  type?: string
  title?: string
  message?: string
  branchId?: string
  tableId?: string
  messageId?: string
  createdAt?: string
}

const ALERT_ROLES = ['ADMIN', 'MANAGER', 'WAITER', 'STAFF']
const MAX_SEEN = 300
const TABLE_LOOKUP_TIMEOUT_MS = 1500

const tableNumberCache = new Map<string, string>()

/** "Bàn 12" for a table id, or '' when it cannot be read quickly. */
async function lookupTableLabel(tableId?: string): Promise<string> {
  const id = String(tableId || '').trim()
  if (!id) return ''
  const cached = tableNumberCache.get(id)
  if (cached !== undefined) return cached
  try {
    const { data } = await api.get(`/tables/${encodeURIComponent(id)}`, { timeout: TABLE_LOOKUP_TIMEOUT_MS })
    const number = data?.number ?? data?.tableNumber
    const label = number !== undefined && number !== null && String(number).trim() ? `Bàn ${number}` : ''
    tableNumberCache.set(id, label)
    return label
  } catch {
    return ''
  }
}

/** Notification types this listener owns; pages must not alert on them again. */
export const STAFF_CHAT_ALERT_TYPES = ['CHAT_MESSAGE', 'CALL_STAFF']

/**
 * Shows a toast, plays a sound and adds a bell entry whenever a customer
 * sends a chat message or presses "call staff", on every staff page.
 */
export function useStaffChatAlerts() {
  const userId = useAuthStore((state) => state.user?.id)
  const userName = useAuthStore((state) => state.user?.name)
  const role = useAuthStore((state) => String(state.user?.role || '').toUpperCase())
  const userBranchId = useAuthStore((state) => String(state.user?.branchId || '').trim())
  const selectedBranchId = useBranchScopeStore((state) => state.selectedBranchId)

  const branchRef = useRef('')
  branchRef.current = String(selectedBranchId || '').trim() || userBranchId

  useEffect(() => {
    if (!userId || !ALERT_ROLES.includes(role)) return

    const socket = createStaffAlertSocket()
    const seen = new Set<string>()

    const onConnect = () => {
      socket.emit('join-staff', { staffId: userId, staffName: userName })
    }

    const onStaffNotification = (payload: StaffAlertPayload) => {
      const type = String(payload?.type || '').toUpperCase()
      if (!STAFF_CHAT_ALERT_TYPES.includes(type)) return

      // The server sends the same event to the branch room and the global room.
      const key = String(payload?.id || `${type}:${payload?.messageId || payload?.createdAt || ''}`)
      if (seen.has(key)) return
      seen.add(key)
      if (seen.size > MAX_SEEN) {
        const oldest = seen.values().next().value
        if (oldest !== undefined) seen.delete(oldest)
      }

      const branchId = branchRef.current
      if (branchId && payload?.branchId && payload.branchId !== branchId) return

      const isCallStaff = type === 'CALL_STAFF'
      const title = String(payload?.title || (isCallStaff ? 'Khách gọi phục vụ' : 'Tin nhắn khách'))
      const message = String(payload?.message || '')
      void lookupTableLabel(payload?.tableId).then((tableLabel) => {
        // Call-staff messages already start with "Bàn N:"; do not repeat it.
        const showTable = tableLabel && !message.startsWith(tableLabel)
        void showRealtimeNotification(
          showTable ? `${title} · ${tableLabel}` : title,
          message,
          isCallStaff ? 'CALL_WAITER' : 'NEW_MESSAGE',
        )
      })
    }

    socket.on('connect', onConnect)
    socket.on('staff-notification', onStaffNotification)
    socket.connect()

    return () => {
      socket.off('connect', onConnect)
      socket.off('staff-notification', onStaffNotification)
      socket.disconnect()
    }
  }, [userId, userName, role])
}
