"""Known geometry and an independent check of quantized sampling footprints."""
from pathlib import Path
import math

from lighting import make, hole, repair, W, H
from studio import decode
from workdir import workspace


def q95(errors):
    return sorted(errors)[math.ceil(.95*len(errors))-1]


def exercise(kind):
    guide = dict(type="structure", points=[[12,39.1],[116,56.07]])
    if kind == "curve":
        guide = dict(type="structure", curve="cubic",
                     points=[[12,35],[12+104/3,55],[12+208/3,55],[116,35]])
    if kind == "period":
        guide.update(points=[[12,48.3],[116,48.3]], period=6)
    if kind == "anchors":
        guide.update(anchors=guide["points"],
                     points=[[37,39.1+16.97*25/104],[91,39.1+16.97*79/104]])
    if kind=="continuation":
        guide.update(continuation="from-start", points=[[6,39.1-6*16.97/104],[91,39.1+79*16.97/104]])
    guides = [guide]
    if kind == "cross":
        guides.append(dict(type="structure", points=[[64.3,6],[64.3,90]]))

    def center(x):
        t=(x-12)/104
        if kind=="curve":
            return 35+60*t*(1-t)
        if kind=="period":
            return 48.3
        return 39.1+16.97*t

    def scene(x,y):
        if hole(x,y):
            return (.1,.03,.95)
        sigma = .75+.85*x/W if kind=="perspective" else 1.15
        distance=abs(y-center(x))
        if kind=="cross":
            distance=min(distance,abs(x-64.3))
        c=.7-.5*math.exp(-.5*(distance/sigma)**2)
        if kind=="period":
            c=.45-.25*math.cos(2*math.pi*distance/6)
        return (c,c,c)

    base=make(scene,hole,forbidden=lambda x,y: 20<=x<22)
    image,stats,choice=repair(base,guides=guides,exclude="forbidden")
    evidence=stats["structures"][0]
    if kind=="period":
        # A horizontal periodic stripe maps to exact pixel centers.
        assert evidence["written"]>0 and evidence["period"] == 6
    else:
        assert evidence["subpixel"]>0
    if kind=="perspective":
        assert evidence["perspective"], evidence
    assert stats["seams"]["patches"] and len(stats["scales"])>=2
    sources=decode(Path("run")/"variant-1-sources-1.png")
    for y,row in enumerate(sources):
        for x,(u,v,b,a) in enumerate(row):
            if not a:
                assert not hole(x+.5,y+.5)
                continue
            r=b & 15
            assert b<16 or r>=2
            assert r<=8 and a==65535
            for j in range(v-1-r,v+r):
                for i in range(u-1-r,u+r):
                    assert 0<=i<W and 0<=j<H and not 20<=i<22
                    assert not hole(i+.5,j+.5)
    errors=[]
    for x in range(37,91):
        if kind=="cross" and abs(x+.5-64.3)<4:
            continue
        cy=center(x+.5)
        if kind=="period":
            sample=[image[y][x][0]/65535-.45 for y in range(42,54)]
            phasor=sum(-v*complex(math.cos((42.5+j-cy)*math.pi/3),
                                 math.sin((42.5+j-cy)*math.pi/3)) for j,v in enumerate(sample))
            errors.append(abs(math.atan2(phasor.imag,phasor.real))/(2*math.pi))
            continue
        values=[(y+.5-cy,max(0,.7-image[y][x][0]/65535)) for y in range(26,70)
                if abs(y+.5-cy)<3]
        errors.append(abs(sum(d*w for d,w in values)/sum(w for _,w in values)))
    print(kind, q95(errors), stats["seams"], evidence["subpixel"])
    assert q95(errors) <= (.1 if kind=="period" else .5)
    if kind=="curve":
        repeat=repair(dict(base,threads=8), "repeat", guides=guides,exclude="forbidden")[2]
        assert repeat["sources"]==choice["sources"] and repeat["pixels"]==choice["pixels"]


if __name__=="__main__":
    for scenario in ("line","curve","period","perspective","cross","anchors","continuation"):
        with workspace():
            exercise(scenario)
