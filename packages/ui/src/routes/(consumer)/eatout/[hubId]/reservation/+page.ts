export function load({ params }: { params: { hubId: string } }) {
  return { hubId: params.hubId };
}
