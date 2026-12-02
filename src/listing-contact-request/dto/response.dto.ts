export class ContactRequestUserResponseDto {
  id!: string;

  requestId!: string;

  userId!: string;

  fullName!: string;

  phone?: string | null;

  email?: string | null;

  avatarUrl?: string | null;

  note?: string | null;

  createdAt!: string;
}

export class ListingContactRequestOnMyListingResponseDto {
  id!: string;

  listingId!: string;

  listingTitle!: string;

  userId!: string;

  fullName!: string;

  phone?: string | null;

  email?: string | null;

  avatarUrl?: string | null;

  note?: string | null;

  createdAt!: string;
}
