// kudowiki.com, kudowiki.dev and their www hosts redirect to kudowiki.org, keeping path and query.
export function onRequest({ request }) {
  const url = new URL(request.url);
  return Response.redirect(`https://kudowiki.org${url.pathname}${url.search}`, 301);
}
