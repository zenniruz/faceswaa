import { FACE_TRIANGLES } from './mesh-data.js';
import { hairRings } from './geometry.js';

/**
 * Builds the warp correspondence mesh between the avatar (source) face and
 * the live driver face. Each vertex carries normalized source UV, normalized
 * destination position and a feather mask (1 = opaque, 0 = transparent).
 *
 * Returned `vertices` is a flat Float32Array of [dstX, dstY, srcU, srcV, mask]
 * ready for a single WebGL2 drawArrays call.
 */
export function buildWarpMesh(sourceLandmarks, driverLandmarks, options = {}) {
  const src = hairRings(sourceLandmarks, options);
  const dst = hairRings(driverLandmarks, options);
  const out = [];

  const pushTri = (aS, bS, cS, aD, bD, cD, ma, mb, mc) => {
    out.push(
      aD.x, aD.y, aS.x, aS.y, ma,
      bD.x, bD.y, bS.x, bS.y, mb,
      cD.x, cD.y, cS.x, cS.y, mc
    );
  };

  // Interior face mesh: 854 MediaPipe triangles, fully opaque.
  for (let i = 0; i < FACE_TRIANGLES.length; i += 3) {
    const a = FACE_TRIANGLES[i], b = FACE_TRIANGLES[i + 1], c = FACE_TRIANGLES[i + 2];
    pushTri(
      sourceLandmarks[a], sourceLandmarks[b], sourceLandmarks[c],
      driverLandmarks[a], driverLandmarks[b], driverLandmarks[c],
      1, 1, 1
    );
  }

  // Two concentric hair/feather rings around the face oval.
  const n = dst.oval.length;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    pushTri(src.oval[i], src.oval[j], src.mid[j], dst.oval[i], dst.oval[j], dst.mid[j], 1, 1, 1);
    pushTri(src.oval[i], src.mid[j], src.mid[i], dst.oval[i], dst.mid[j], dst.mid[i], 1, 1, 1);
    pushTri(src.mid[i], src.mid[j], src.outer[j], dst.mid[i], dst.mid[j], dst.outer[j], 1, 1, 0);
    pushTri(src.mid[i], src.outer[j], src.outer[i], dst.mid[i], dst.outer[j], dst.outer[i], 1, 0, 0);
  }

  return {
    vertices: new Float32Array(out),
    vertexCount: out.length / 5,
    outerRing: dst.outer,
  };
}

/**
 * Canvas2D transform [a,b,c,d,e,f] mapping source triangle -> dest triangle.
 *   x = a*sx + c*sy + e,  y = b*sx + d*sy + f
 */
export function triangleAffine(s1, s2, s3, d1, d2, d3) {
  const det = (s2.x - s1.x) * (s3.y - s1.y) - (s3.x - s1.x) * (s2.y - s1.y);
  if (Math.abs(det) < 1e-10) return null;
  // Inverse of the 3x3 matrix whose rows are [s.x, s.y, 1].
  const inv = [
    (s3.y - s1.y) / det, (s2.y - s3.y) / det, (s1.y - s2.y) / det,
    (s1.x - s3.x) / det, (s3.x - s2.x) / det, (s2.x - s1.x) / det,
    (s2.x * s3.y - s3.x * s2.y) / det,
    (s3.x * s1.y - s1.x * s3.y) / det,
    (s1.x * s2.y - s2.x * s1.y) / det,
  ];
  return [
    inv[0] * d1.x + inv[1] * d2.x + inv[2] * d3.x,
    inv[0] * d1.y + inv[1] * d2.y + inv[2] * d3.y,
    inv[3] * d1.x + inv[4] * d2.x + inv[5] * d3.x,
    inv[3] * d1.y + inv[4] * d2.y + inv[5] * d3.y,
    inv[6] * d1.x + inv[7] * d2.x + inv[8] * d3.x,
    inv[6] * d1.y + inv[7] * d2.y + inv[8] * d3.y,
  ];
}
