use crate::{
    geology::{Stone, bed},
    math::*,
    mesh::{Mesh, SOIL},
};

// Each voxel stores diffuse reflectance and the fraction of a ray bundle
// intercepted over 20 cm. Keep the same grid in irradiance.wgsl.
pub const SIZE: [u32; 3] = [80, 88, 272];
const STEP: f32 = 0.2;
const OFFSET: V = V::new(8., 4., 30.);

fn index(size: [u32; 3], x: u32, y: u32, z: u32) -> usize {
    (x + size[0] * (y + size[1] * z)) as usize
}
// Accumulate optical thickness before quantizing. A single facet of a
// fern is often far below one 8-bit step, even in a dense thicket.
fn add_geometry(grid: &mut [[f32; 4]], mesh: &Mesh, foliage: bool, size: [u32; 3], step: f32) {
    let extinction = (if foliage { 0.438 } else { 0.64 }) * (0.5 / (step * step));
    let bounds = V::from_array(size.map(|x| x as f32));
    for tri in mesh.idx.as_chunks::<3>().0 {
        let first = &mesh.verts[tri[0] as usize];
        if !foliage && first.tint[3] <= SOIL {
            continue;
        }
        let [a, b, c] = tri.map(|i| mesh.verts[i as usize].pos());
        let center = (a + b + c) * (1. / 3.);
        let opacity = (a - b).cross(c - b).length() * extinction;
        let mut stamp = |q: V, amount: f32| {
            let p = (q + OFFSET) / step;
            if p.min_element() < 0. || p.cmpge(bounds).any() {
                return;
            }
            let [x, y, z] = p.as_uvec3().to_array();
            let voxel = &mut grid[index(size, x, y, z)];
            for (col, tint) in voxel[..3].iter_mut().zip(first.tint) {
                *col += tint as f32 * amount;
            }
            voxel[3] += amount;
        };
        // Split the contribution of the long facets of trunk sections.
        if !foliage && (a - b).length_squared().max((a - c).length_squared()) > step * step {
            for tip in [a, b, c] {
                stamp((tip + center) * 0.5, opacity / 3.);
            }
        } else {
            stamp(center, opacity);
        }
    }
}

fn composite(solid: &mut [u8; 4], plants: [f32; 4]) {
    let thickness = plants[3];
    if thickness <= 0. {
        return;
    }
    let through = (-thickness).exp();
    let opaque = 1. - through;
    let combined = opaque + through * solid[3] as f32 / 255.;
    let weight = opaque / combined.max(1e-6);
    for (col, sum) in solid[..3].iter_mut().zip(plants) {
        *col = (mix(*col as f32, sum / thickness, weight) + 0.5) as u8;
    }
    solid[3] = (combined * 255. + 0.5) as u8;
}

pub fn grid_size(level: u32) -> [u32; 3] {
    if matches!(level, 1 | 2) { SIZE.map(|v| v / 2) } else { SIZE }
}

pub fn voxelize_sized(stone: &Stone, ground: [&Mesh; 2], leaves: &[Mesh], size: [u32; 3]) -> Vec<[u8; 4]> {
    let [nx, ny, nz] = size;
    let step = STEP * SIZE[0] as f32 / nx as f32;
    let mut grid = vec![[0u8; 4]; (nx * ny * nz) as usize];
    for z in 0..nz {
        for x in 0..nx {
            let column = step * (v(x as f32, 0., z as f32) + V::splat(0.5)) - OFFSET;
            let floor = bed(column.x, column.z);
            for y in 0..ny {
                let p = column + V::Y * (step * y as f32);
                let cliff = stone.dist(p);
                let d = cliff.min(p.y - floor);
                if d >= step * 0.55 {
                    continue;
                }
                let c = if p.y - floor < cliff {
                    if p.y > -0.02 {
                        [98, 64, 32]
                    } else {
                        [36, 36, 23]
                    }
                } else {
                    [34, 36, 20]
                };
                let opacity = ((0.55 - d / step) * 255.) as u8;
                grid[index(size, x, y, z)] = [c[0], c[1], c[2], opacity];
            }
        }
    }
    let mut plants = vec![[0.; 4]; grid.len()];
    for solid in ground {
        add_geometry(&mut plants, solid, false, size, step);
    }
    for layer in leaves {
        add_geometry(&mut plants, layer, true, size, step);
    }
    for (solid, coverage) in grid.iter_mut().zip(plants) {
        composite(solid, coverage);
    }
    grid
}

// Retain the original grid entry point for CPU regression tests.
#[cfg(test)]
pub fn voxelize(stone: &Stone, ground: [&Mesh; 2], leaves: &[Mesh]) -> Vec<[u8; 4]> {
    voxelize_sized(stone, ground, leaves, SIZE)
}

#[test]
fn mobile_grid_preserves_extent_and_reduces_allocation() {
    assert_eq!(grid_size(1), [40, 44, 136]);
    assert_eq!(grid_size(2), grid_size(1));
    assert_eq!(grid_size(0), SIZE);
    assert_eq!(grid_size(3), SIZE);
    assert_eq!(grid_size(1).iter().product::<u32>() * 8, SIZE.iter().product::<u32>());
}

#[test]
fn leaf_coverage_is_independent_of_tessellation() {
    use crate::mesh::{LEAF, Vertex};
    let coverage = |steps: u32| {
        let mut mesh = Mesh::default();
        let width = steps + 1;
        for i in 0..width {
            for j in 0..width {
                let p = V::splat(0.05) - OFFSET + v(i as f32, 0., j as f32) * (0.1 / steps as f32);
                let a = mesh.push(Vertex::plain(p, V::Y, v(0.1, 0.3, 0.04), LEAF));
                if i < steps && j < steps {
                    let b = a + width;
                    mesh.idx.extend([a, a + 1, b, b, a + 1, b + 1]);
                }
            }
        }
        let mut plants = [[0.; 4]];
        let mut voxel = [0; 4];
        add_geometry(&mut plants, &mesh, true, SIZE, STEP);
        composite(&mut voxel, plants[0]);
        voxel
    };
    let whole = coverage(1);
    assert!(whole[3] > 0);
    assert_eq!(whole, coverage(32));
}
