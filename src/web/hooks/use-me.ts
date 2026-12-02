import { useQuery } from '@tanstack/react-query'
import { getCurrentUser } from '../lib/api'

/**
 * The signed-in user and what they may do without asking:
 *  - admin: runs the server (admins and the owner);
 *  - trusted: albums download right away (admins, owner, Auto-Approve users).
 * Whole discographies and follows always need an admin's confirmed OK.
 */
export function useMe() {
  const { data: user } = useQuery({ queryKey: ['currentUser'], queryFn: getCurrentUser })
  const admin = !!user && (user.isAdmin || user.isOwner === true)
  const trusted = admin || user?.autoApproveRequests === true
  return { user, admin, trusted, loaded: user !== undefined }
}
