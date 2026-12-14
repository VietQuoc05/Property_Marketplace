export function maskPhoneNumber(phone: string): string {
  const trimmed = phone.trim();
  if (trimmed.length <= 3) {
    return '*'.repeat(trimmed.length);
  }
  return '*'.repeat(trimmed.length - 3) + trimmed.slice(-3);
}

export function sanitizePublicUser<
  T extends {
    id?: string;
    phone?: string | null;
    email?: string | null;
    hidePhone?: boolean;
    hideEmail?: boolean;
  },
>(user: T | null | undefined, viewerId?: string): T | null | undefined {
  if (!user) return user;
  if (viewerId && user.id === viewerId) return user;

  return {
    ...user,
    phone: user.phone
      ? user.hidePhone
        ? maskPhoneNumber(user.phone)
        : user.phone
      : null,
    email: user.hideEmail
      ? 'Email đã ẩn'
      : (user.email ?? null),
  };
}

export function sanitizeListingCreator<
  T extends {
    createdBy?: {
      id?: string;
      phone?: string | null;
      email?: string | null;
      hidePhone?: boolean;
      hideEmail?: boolean;
    } | null;
  },
>(listing: T, viewerId?: string): T {
  if (!listing || !listing.createdBy) return listing;
  return {
    ...listing,
    createdBy: sanitizePublicUser(listing.createdBy, viewerId) as T['createdBy'],
  };
}
