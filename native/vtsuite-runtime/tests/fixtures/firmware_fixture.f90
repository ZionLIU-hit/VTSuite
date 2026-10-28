module firmware_fixture_arrays
    use iso_c_binding
    implicit none

    integer(c_int32_t), bind(C, name="FortranMatrix"), save :: &
        FortranMatrix(-2:3, -1:1) = reshape([ &
            701, 702, 703, 704, 705, 706, &
            801, 802, 803, 804, 805, 806, &
            901, 902, 903, 904, 905, 906 &
        ], [6, 3])

    integer(c_int16_t), bind(C, name="FortranVector"), save :: &
        FortranVector(-3:0) = [21, 22, 23, 24]
end module firmware_fixture_arrays
