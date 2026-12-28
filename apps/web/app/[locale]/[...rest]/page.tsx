import { notFound } from 'next/navigation';

/** Any address no other route matches: shows this app's own 404 page instead of the framework's. */
export default function UnknownPage() {
  notFound();
}
