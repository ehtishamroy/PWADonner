import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';
import { db } from '@/lib/db';
import { getShopStatus, SHOP_CLOSED_MESSAGE } from '@/lib/shop-status';

export async function POST(req: NextRequest) {
    const session = await getSession();
    if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const user = await db.user.findUnique({ where: { id: session.userId } });
    if (!user || user.role !== 'family') {
        return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    // Toys can only be reserved while the shop is open — for every family,
    // special families included.
    if (!(await getShopStatus()).isOpen) {
        return NextResponse.json({ error: SHOP_CLOSED_MESSAGE, code: 'SHOP_CLOSED' }, { status: 403 });
    }

    const settings = await db.appSettings.findUnique({ where: { id: 'singleton' } }).catch(() => null);
    const requireApproval = settings?.familyApprovalRequired ?? true;
    const isSpecial = (user as { familySpecial?: boolean }).familySpecial === true;
    if (requireApproval && !user.familyApproved && !isSpecial) {
        return NextResponse.json({ error: 'Dein Konto wurde noch nicht freigeschaltet.' }, { status: 403 });
    }

    const { id } = await req.json();
    if (!id) return NextResponse.json({ error: 'ID required' }, { status: 400 });

    const MAX_ACTIVE = 5; // matches the per-family checkout limit

    try {
        // Cap how many items one family can hold at once, so a single account
        // cannot lock the whole shop by reserving/renewing unlimited items.
        // Special families are exempt (same rule as the toy-selection limit).
        if (!isSpecial) {
            const alreadyMine = await db.donation.findFirst({
                where: { id, reservedByFamilyId: user.id, reservedUntil: { gt: new Date() } },
                select: { id: true },
            });
            if (!alreadyMine) {
                const activeCount = await db.donation.count({
                    where: {
                        OR: [
                            { reservedByFamilyId: user.id, reservedUntil: { gt: new Date() } },
                            { selectedByFamilyId: user.id, status: { in: ['selected', 'sent'] } },
                        ],
                    },
                });
                if (activeCount >= MAX_ACTIVE) {
                    return NextResponse.json(
                        { error: `Maximal ${MAX_ACTIVE} Spielzeuge gleichzeitig.` },
                        { status: 409 },
                    );
                }
            }
        }

        const reservedUntil = new Date(Date.now() + 30 * 60 * 1000); // 30 mins
        
        const result = await db.donation.updateMany({
            where: { 
                id, 
                status: 'approved',
                selectedByFamilyId: null, // already belongs to a family
                OR: [
                    { reservedUntil: null },
                    { reservedUntil: { lt: new Date() } },
                    { reservedByFamilyId: user.id }
                ]
            },
            data: { 
                reservedByFamilyId: user.id, 
                reservedUntil 
            },
        });

        if (result.count === 0) {
            return NextResponse.json({ error: 'Already reserved or unavailable' }, { status: 409 });
        }

        return NextResponse.json({ ok: true, reservedUntil });
    } catch (e) {
        console.error('Reserve error', e);
        return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
    }
}
