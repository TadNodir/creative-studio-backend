async function check() {
  // Check: single object wrapped in array, then destructured
  const { resolve, bestFromSrcset } = [{
    resolve: (href: string) => href,
    bestFromSrcset: (srcset: string) => srcset,
  }][0]!;
  
  const body = (() => {
    const { r, b } = [{
      r: (href: string) => href.trim(),
      b: (s: string) => s.toUpperCase(),
    }][0]!;
    return { r: r('hi'), b: b('hello') };
  }).toString();
  
  console.log('Object in array trick:');
  console.log('HAS __name:', body.includes('__name'));
  console.log('result:', resolve('test'), bestFromSrcset('hello'));
}
check();
